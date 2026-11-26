import type { Pool, PoolClient } from "pg";
import { quoteIdent } from "./migrations.ts";

/** lease を別の holder に取られたあとの書き込み。Session を失敗させ、その Pod は session を手放す。 */
export class LeaseLost extends Error {
  constructor(sessionId: string, holder: string) {
    super(`Lease of session ${sessionId} is no longer held by ${holder}`);
    this.name = "LeaseLost";
  }
}

export interface Lease {
  readonly sessionId: string;
  readonly holder: string;
  /** 取り直すたびに増える fencing token。古い holder の commit はこれで弾く。 */
  readonly token: number;
}

export interface LeaseOptions {
  readonly pool: Pool;
  readonly schema: string;
  readonly ttlMs: number;
}

/**
 * session ごとの lease。Pi Durable の storage はプロセスをまたぐロックを持たないので、
 * 期限付きの lease と fencing token で、一つの session に書き込むプロセスを一つに保つ。
 * Pod が落ちて更新が止まれば期限が切れ、別の Pod が取って resume する。
 */
export class LeaseManager {
  readonly #pool: Pool;
  readonly #table: string;
  readonly #ttlMs: number;

  constructor(options: LeaseOptions) {
    this.#pool = options.pool;
    this.#table = `${quoteIdent(options.schema)}.leases`;
    this.#ttlMs = options.ttlMs;
  }

  get ttlMs(): number {
    return this.#ttlMs;
  }

  /** いまどこかの holder がその session の有効な lease を持っているか。 */
  async held(sessionId: string): Promise<boolean> {
    return ((await this.#pool.query(`SELECT 1 FROM ${this.#table} WHERE session_id = $1 AND expires_at > now()`, [sessionId])).rowCount ?? 0) > 0;
  }

  /** 空いているか期限切れの lease を取る。ほかの holder が有効な lease を持っていれば undefined。 */
  async acquire(sessionId: string, holder: string): Promise<Lease | undefined> {
    const result = await this.#pool.query<{ token: string }>(
      `INSERT INTO ${this.#table} AS l (session_id, holder, token, expires_at)
       VALUES ($1, $2, 1, now() + make_interval(secs => $3::double precision / 1000))
       ON CONFLICT (session_id) DO UPDATE
         SET holder = excluded.holder, token = l.token + 1, expires_at = excluded.expires_at
         WHERE l.expires_at <= now() OR l.holder = excluded.holder
       RETURNING token`,
      [sessionId, holder, this.#ttlMs],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : { sessionId, holder, token: Number(row.token) };
  }

  /** 期限を延ばす。取られていたら false を返し、呼び手は session を閉じる。 */
  async renew(lease: Lease): Promise<boolean> {
    const result = await this.#pool.query(
      `UPDATE ${this.#table} SET expires_at = now() + make_interval(secs => $4::double precision / 1000)
       WHERE session_id = $1 AND holder = $2 AND token = $3 AND expires_at > now()`,
      [lease.sessionId, lease.holder, lease.token, this.#ttlMs],
    );
    return result.rowCount === 1;
  }

  /** 正常に閉じたときは期限を今にして、次の holder が待たずに取れるようにする。 */
  async release(lease: Lease): Promise<void> {
    await this.#pool.query(
      `UPDATE ${this.#table} SET expires_at = now() WHERE session_id = $1 AND holder = $2 AND token = $3`,
      [lease.sessionId, lease.holder, lease.token],
    );
  }

  /**
   * commit の transaction の中で lease を確かめ、行をロックする。ロックしたまま commit するので、
   * この確認と書き込みの間に別の holder が lease を取って書くことはできない。
   */
  async fence(client: PoolClient, lease: Lease): Promise<void> {
    const result = await client.query(
      `SELECT 1 FROM ${this.#table}
       WHERE session_id = $1 AND holder = $2 AND token = $3 AND expires_at > now() FOR UPDATE`,
      [lease.sessionId, lease.holder, lease.token],
    );
    if (result.rowCount !== 1) throw new LeaseLost(lease.sessionId, lease.holder);
  }
}
