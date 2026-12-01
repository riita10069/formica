import type { Pool } from "pg";
import { quoteIdent } from "./migrations.ts";

/** worker が heartbeat で書く自分の負荷。 */
export interface WorkerLoad {
  readonly holder: string;
  readonly role: string;
  readonly model?: string;
  readonly capacity: number;
  /** 動いている session の数。 */
  readonly running: number;
  /** 使っている重い sandbox の数。 */
  readonly sandboxes: number;
  /** 動いているツール呼び出しの数。 */
  readonly tools: number;
}

export interface ModelLimit {
  readonly tpm: number;
  readonly concurrency: number;
}

/**
 * スケールの指標と LLM の呼び出しの窓。worker は自分の負荷を書き、KEDA は desired_replicas で Pod の数を読む。LLM の呼び出しは
 * モデルごとに、直近の一分の token と動いている呼び出しの数が上限に収まるときだけ始める。上限の確かめと記録は、serializable
 * の transaction で行い、Pod が何台あっても上限を越えない。
 */
export class ScalingStore {
  readonly #pool: Pool;
  readonly #schema: string;
  readonly #session: () => string | undefined;

  /** session は、今の呼び出しがどの session のものかを返す。LLM の呼び出しの行に残し、使ったお金を session に辿れるようにする。 */
  constructor(pool: Pool, schema: string, session: () => string | undefined = () => undefined) {
    this.#pool = pool;
    this.#schema = quoteIdent(schema);
    this.#session = session;
  }

  async report(load: WorkerLoad): Promise<void> {
    await this.#pool.query(
      `INSERT INTO ${this.#schema}.worker_status (holder, role, model, capacity, running, sandboxes, tools, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, clock_timestamp())
       ON CONFLICT (holder) DO UPDATE SET role = $2, model = $3, capacity = $4, running = $5, sandboxes = $6, tools = $7, updated_at = clock_timestamp()`,
      [load.holder, load.role, load.model ?? null, load.capacity, load.running, load.sandboxes, load.tools],
    );
    if (load.model !== undefined) {
      await this.#pool.query(
        `INSERT INTO ${this.#schema}.role_models (role, model) VALUES ($1, $2) ON CONFLICT (role) DO UPDATE SET model = $2, updated_at = clock_timestamp()`,
        [load.role, load.model],
      );
    }
  }

  /**
   * 止まる worker は自分の行を古くし、Pod の数から外れる。縛られた利用者は表の DELETE を持たないので消さず、一時間より古い行を
   * dispatcher が消す。
   */
  async leave(holder: string): Promise<void> {
    await this.#pool.query(`UPDATE ${this.#schema}.worker_status SET updated_at = now() - interval '2 hours' WHERE holder = $1`, [holder]);
  }

  /** 固定層の scaling の決まりを置く。どの worker も起動したときに書き、最後に書いたものが効く。 */
  async publish(rules: unknown): Promise<void> {
    await this.#pool.query(
      `INSERT INTO ${this.#schema}.scaling_limits (id, rules) VALUES (true, $1) ON CONFLICT (id) DO UPDATE SET rules = $1, updated_at = clock_timestamp()`,
      [JSON.stringify(rules)],
    );
  }

  async desiredReplicas(role: string, capacity: number, connections: number, sandboxes: boolean): Promise<number> {
    const result = await this.#pool.query<{ n: number }>(`SELECT ${this.#schema}.desired_replicas($1, $2, $3, $4) AS n`, [role, capacity, connections, sandboxes]);
    return result.rows[0]?.n ?? 0;
  }

  /**
   * LLM の呼び出しを一つ始めてよいかを確かめ、よければ見積もりの token で記録して ID を返す。上限に届いていれば undefined を返し、
   * 呼ぶ側が間を空けて試し直す。一つの呼び出しが quota より大きいときは quota に丸め、いつまでも待たせない。
   */
  async tryReserve(call: { readonly model: string; readonly role: string; readonly holder: string; readonly estimate: number }, limit: ModelLimit): Promise<number | undefined> {
    // 窓は serializable の transaction で確かめて書き、同時に確かめた二つの呼び出しの片方を PostgreSQL に断らせて試し直す。
    // advisory lock は鍵がコードに書いた値で、database のどの利用者でも同じ鍵を取って持ち続けられるので、builder や評価の候補の
    // コードが本番のすべての役割の呼び出しを止められてしまう。serializable の確かめは誰も待たせない。
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#reserveOnce(call, limit);
      } catch (error) {
        if ((error as { code?: string }).code !== "40001" || attempt >= 50) throw error;
        await new Promise((resolve) => setTimeout(resolve, Math.random() * 20 * Math.min(attempt + 1, 10)));
      }
    }
  }

  async #reserveOnce(call: { readonly model: string; readonly role: string; readonly holder: string; readonly estimate: number }, limit: ModelLimit): Promise<number | undefined> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL SERIALIZABLE");
      const window = await client.query<{ used: string; inflight: string }>(
        `SELECT coalesce(sum(coalesce(used, reserved)) FILTER (WHERE started_at > now() - interval '60 seconds'), 0) AS used,
                count(*) FILTER (WHERE finished_at IS NULL AND started_at > now() - interval '10 minutes') AS inflight
         FROM ${this.#schema}.llm_calls WHERE model = $1 AND (role = 'builder') = ($2 = 'builder') AND started_at > now() - interval '10 minutes'`,
        [call.model, call.role],
      );
      const used = Number(window.rows[0]?.used ?? 0);
      const inflight = Number(window.rows[0]?.inflight ?? 0);
      const estimate = Math.min(Math.max(1, Math.ceil(call.estimate)), limit.tpm);
      if (inflight >= limit.concurrency || (used > 0 && used + estimate > limit.tpm)) {
        await client.query("ROLLBACK");
        return undefined;
      }
      const inserted = await client.query<{ id: string }>(
        `INSERT INTO ${this.#schema}.llm_calls (model, role, holder, reserved, session_id) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
        [call.model, call.role, call.holder, estimate, this.#session() ?? null],
      );
      await client.query("COMMIT");
      return Number(inserted.rows[0]!.id);
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** 呼び出しが終わったら、本当に使った token で記録を直す。 */
  async finish(id: number, used: number): Promise<void> {
    await this.#pool.query(`UPDATE ${this.#schema}.llm_calls SET finished_at = clock_timestamp(), used = $2 WHERE id = $1`, [id, Math.max(0, Math.round(used))]);
  }

  /** 一日より古い記録を消す。 */
  async prune(): Promise<void> {
    await this.#pool.query(`DELETE FROM ${this.#schema}.llm_calls WHERE started_at < now() - interval '1 day'`);
    await this.#pool.query(`DELETE FROM ${this.#schema}.worker_status WHERE updated_at < now() - interval '1 hour'`);
  }
}
