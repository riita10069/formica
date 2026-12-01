import type { MailboxMessage, PendingMessage, Role, SessionDirectory, SessionInfo, SessionOwner } from "@formica/core";
import type { Pool } from "pg";
import { quoteIdent } from "./migrations.ts";

/** mailbox に何か届いたことを、その役割の worker に知らせる channel。 */
export const MAILBOX_CHANNEL = "formica_mailbox";

interface SessionRow {
  session_id: string;
  role: Role;
  owner: SessionOwner | null;
  status: "open" | "closed";
}

const toInfo = (row: SessionRow): SessionInfo => ({
  sessionId: row.session_id,
  role: row.role,
  status: row.status,
  ...(row.owner === null ? {} : { owner: row.owner }),
});

/**
 * session の一覧と mailbox を PostgreSQL に置く。session の storage と同じ database にあるので、
 * session を作ってから最初の指示を送るまでの間に Pod が落ちても、作り直しと再送はどちらも冪等で済む。
 */
/** mailbox の指示を試す回数の上限。超えた指示は dead letter に移す。 */
export const MAX_MAILBOX_ATTEMPTS = 5;

/** 同じ session に同じ id で、別の中身の指示がもうある。試し直しても変わらない。 */
export class MailboxIdTakenError extends Error {
  constructor(id: string, sessionId: string) {
    super(`The mailbox id ${id} of session ${sessionId} is already taken by another message`);
    this.name = "MailboxIdTakenError";
  }
}

export class PostgresSessionDirectory implements SessionDirectory {
  readonly #pool: Pool;
  readonly #sessions: string;
  readonly #mailbox: string;
  readonly #leases: string;

  constructor(pool: Pool, schema: string) {
    this.#pool = pool;
    const s = quoteIdent(schema);
    this.#sessions = `${s}.sessions`;
    this.#mailbox = `${s}.mailbox`;
    this.#leases = `${s}.leases`;
  }

  async create(info: { sessionId: string; role: Role; owner?: SessionOwner }): Promise<void> {
    await this.#pool.query(
      `INSERT INTO ${this.#sessions} (session_id, role, owner, status) VALUES ($1, $2, $3, 'open')
       ON CONFLICT (session_id) DO NOTHING`,
      [info.sessionId, info.role, info.owner === undefined ? null : JSON.stringify(info.owner)],
    );
  }

  async get(sessionId: string): Promise<SessionInfo | undefined> {
    const result = await this.#pool.query<SessionRow>(
      `SELECT session_id, role, owner, status FROM ${this.#sessions} WHERE session_id = $1`,
      [sessionId],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : toInfo(row);
  }

  async ownedBy(owner: SessionOwner): Promise<readonly SessionInfo[]> {
    const result = await this.#pool.query<SessionRow>(
      `SELECT session_id, role, owner, status FROM ${this.#sessions}
       WHERE owner->>'sessionId' = $1 AND (owner->>'taskId')::bigint = $2 ORDER BY session_id`,
      [owner.sessionId, owner.taskId],
    );
    return result.rows.map(toInfo);
  }

  /** session のどの task が持つかによらず、session が持つ作業の session。respond が、取り消す session の作業も止めるのに使う。 */
  async ownedBySession(sessionId: string): Promise<readonly SessionInfo[]> {
    const result = await this.#pool.query<SessionRow>(`SELECT session_id, role, owner, status FROM ${this.#sessions} WHERE owner->>'sessionId' = $1 ORDER BY session_id`, [sessionId]);
    return result.rows.map(toInfo);
  }

  /** session が開いているか閉じたか。無い session は undefined。 */
  async status(sessionId: string): Promise<"open" | "closed" | undefined> {
    const result = await this.#pool.query<{ status: "open" | "closed" }>(`SELECT status FROM ${this.#sessions} WHERE session_id = $1`, [sessionId]);
    return result.rows[0]?.status;
  }

  /**
   * dispatcher が始め直さない session に印を付けるか外す。運用者が止めた session と落ちた session は、workflow が閉じて
   * いるので仕事が残っていても動かない。印のある session は、KEDA の仕事にも dispatcher の知らせの先にも数えない。
   */
  async park(sessionId: string, parked: boolean): Promise<void> {
    await this.#pool.query(`UPDATE ${this.#sessions} SET parked = $2 WHERE session_id = $1`, [sessionId, parked]);
  }

  /**
   * 印の付いた開いている session を、名前の順に after より後ろから limit まで。dispatcher が、Temporal で workflow が動き直したものの
   * 印を外すために、回ごとに続きから読む。
   */
  async parked(role: Role, limit: number, after = ""): Promise<readonly string[]> {
    const result = await this.#pool.query<{ session_id: string }>(
      `SELECT session_id FROM ${this.#sessions} WHERE role = $1 AND status = 'open' AND parked AND session_id > $3 ORDER BY session_id LIMIT $2`,
      [role, limit, after],
    );
    return result.rows.map((row) => row.session_id);
  }

  /** session がどの固定層の版の下で開かれたかを残す。開くたびに書き直し、どの実行もそのときの決まりに辿れるようにする。 */
  async stampPolicy(sessionId: string, version: string): Promise<void> {
    await this.#pool.query(`UPDATE ${this.#sessions} SET policy_version = $2 WHERE session_id = $1 AND policy_version IS DISTINCT FROM $2`, [sessionId, version]);
  }

  /** session が最後に開かれたときの固定層の版。 */
  async policyOf(sessionId: string): Promise<string | undefined> {
    const result = await this.#pool.query<{ policy_version: string | null }>(`SELECT policy_version FROM ${this.#sessions} WHERE session_id = $1`, [sessionId]);
    return result.rows[0]?.policy_version ?? undefined;
  }

  async close(sessionId: string): Promise<void> {
    await this.#pool.query(`UPDATE ${this.#sessions} SET status = 'closed', active = false WHERE session_id = $1`, [
      sessionId,
    ]);
  }

  /** 新しく書けば true、同じ宛先に同じ中身がもうあれば false を返す。 */
  async send(id: string, sessionId: string, message: MailboxMessage): Promise<boolean> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      const inserted = await client.query(
        // 衝突の対象を書かない。対象を書くと PostgreSQL は新しい行に SELECT の決まりも当てるので、評価の候補の利用者は、読めない
        // judge と QA の作業の session に依頼を書けない。一意な鍵は (session_id, id) だけなので、対象を書かなくても同じ衝突を受ける。
        `INSERT INTO ${this.#mailbox} (id, session_id, message) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`,
        [id, sessionId, JSON.stringify(message)],
      );
      if (inserted.rowCount !== 1) {
        // 同じ id の指示が既にあるなら、同じ宛先の同じ指示のときだけ、届け直しとして黙って済ませる。別の中身で id を先に取られて
        // いたら、依頼や停止を握りつぶされないよう、黙らずに失敗にする。
        const existing = await client.query<{ session_id: string; message: string }>(`SELECT session_id, message FROM ${this.#mailbox} WHERE session_id = $1 AND id = $2`, [sessionId, id]);
        const row = existing.rows[0];
        // 止める知らせは理由だけが違っても同じ知らせとみなす。task はやり直しの途中で別の理由を付けて止め直すことがあり、
        // 止める先はどちらでも同じなので、二度目を失敗にすると task が報告の段から進めなくなる。
        const sameAbort = row !== undefined && message.kind === "abort" && (JSON.parse(row.message) as MailboxMessage).kind === "abort";
        if (row !== undefined && (row.session_id !== sessionId || (row.message !== JSON.stringify(message) && !sameAbort))) {
          throw new MailboxIdTakenError(id, sessionId);
        }
      }
      if (inserted.rowCount === 1) {
        const role = await client.query<{ role: string }>(`SELECT role FROM ${this.#sessions} WHERE session_id = $1`, [
          sessionId,
        ]);
        if (role.rows[0] === undefined) throw new Error(`Unknown session: ${sessionId}`);
        // NOTIFY は commit のときに届くので、受け手が mailbox を読んだときには行が見える。
        await client.query("SELECT pg_notify($1, $2)", [MAILBOX_CHANNEL, role.rows[0].role]);
      }
      await client.query("COMMIT");
      return inserted.rowCount === 1;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** その役割の開いている session の名前。名前の順に並べる。見張りはここから始め、Temporal の検索は使わない。 */
  async openSessions(role: Role): Promise<readonly string[]> {
    const result = await this.#pool.query<{ session_id: string }>(`SELECT session_id FROM ${this.#sessions} WHERE role = $1 AND status = 'open' ORDER BY session_id`, [role]);
    return result.rows.map((row) => row.session_id);
  }

  async pending(sessionId: string, limit: number): Promise<readonly PendingMessage[]> {
    const result = await this.#pool.query<{ id: string; session_id: string; message: string; dead: boolean }>(
      `SELECT id, session_id, message, dead_at IS NOT NULL AS dead FROM ${this.#mailbox}
       WHERE session_id = $1 AND acked_at IS NULL ORDER BY created_at, id LIMIT $2`,
      [sessionId, limit],
    );
    return result.rows.map((row) => ({
      id: row.id,
      sessionId: row.session_id,
      message: JSON.parse(row.message) as MailboxMessage,
      ...(row.dead ? { dead: true } : {}),
    }));
  }

  async fail(message: Pick<PendingMessage, "id" | "sessionId">, error: string): Promise<boolean> {
    const result = await this.#pool.query<{ dead: boolean }>(
      `UPDATE ${this.#mailbox} SET attempts = attempts + 1, last_error = $3,
         dead_at = CASE WHEN attempts + 1 >= $4 THEN now() ELSE NULL END
       WHERE session_id = $1 AND id = $2 AND acked_at IS NULL RETURNING dead_at IS NOT NULL AS dead`,
      [message.sessionId, message.id, error.slice(0, 2000), MAX_MAILBOX_ATTEMPTS],
    );
    return result.rows[0]?.dead === true;
  }

  async ack(message: Pick<PendingMessage, "id" | "sessionId">): Promise<void> {
    await this.#pool.query(`UPDATE ${this.#mailbox} SET acked_at = now() WHERE session_id = $1 AND id = $2 AND acked_at IS NULL`, [message.sessionId, message.id]);
  }

  /**
   * この役割の worker が開くべき session。lease が空いていて、仕事があるか、眠りの期限が来たか、
   * mailbox に未処理の指示があるもの。古い順に返し、取り残される session を作らない。
   */
  /**
   * 役割の worker が取れる session。scope が colleague なら役割の会話だけ、desks なら作業の session だけを返す。評価の Job では、
   * 評価される側の process が judge と QA の役割の会話を受け持ち、採点する process が作業の session だけを受け持つ。
   */
  async claimable(role: Role, limit: number, exclude: readonly string[], scope: "all" | "colleague" | "desks" = "all"): Promise<readonly string[]> {
    const scoped = scope === "colleague" ? "AND s.session_id = s.role" : scope === "desks" ? "AND s.session_id <> s.role" : "";
    const result = await this.#pool.query<{ session_id: string }>(
      `SELECT s.session_id FROM ${this.#sessions} s
       LEFT JOIN ${this.#leases} l ON l.session_id = s.session_id
       WHERE s.role = $1 AND s.status = 'open' AND NOT s.parked AND (l.session_id IS NULL OR l.expires_at <= now())
         AND NOT (s.session_id = ANY($3::text[])) ${scoped}
         AND (s.active OR s.wake_at <= now()
              OR EXISTS (SELECT 1 FROM ${this.#mailbox} m WHERE m.session_id = s.session_id AND m.acked_at IS NULL))
       ORDER BY s.created_at, s.session_id LIMIT $2`,
      [role, limit, exclude],
    );
    return result.rows.map((row) => row.session_id);
  }

  /**
   * Harness の onWake の知らせを記録する。眠った session は wake_at か mailbox の指示で起こされる。lease を渡すと、その lease が
   * 今も持ち主であるときだけ書く。lease を失った Pod が、新しい持ち主の session の眠りを上書きしないようにする。
   */
  async setWake(sessionId: string, wake: { active: boolean; at?: number }, lease?: { readonly holder: string; readonly token: number }): Promise<boolean> {
    const fenced = lease === undefined ? "" : ` AND EXISTS (SELECT 1 FROM ${this.#leases} l WHERE l.session_id = $1 AND l.holder = $4 AND l.token = $5)`;
    const result = await this.#pool.query(`UPDATE ${this.#sessions} SET active = $2, wake_at = $3 WHERE session_id = $1${fenced}`, [
      sessionId,
      wake.active,
      wake.at === undefined ? null : new Date(wake.at),
      ...(lease === undefined ? [] : [lease.holder, lease.token]),
    ]);
    return (result.rowCount ?? 0) > 0;
  }

  /** 次に眠りから覚める session の時刻。worker はそこまでを上限に待つ。 */
  async nextWake(role: Role): Promise<Date | undefined> {
    const result = await this.#pool.query<{ at: Date | null }>(
      `SELECT min(wake_at) AS at FROM ${this.#sessions} WHERE role = $1 AND status = 'open' AND NOT active`,
      [role],
    );
    return result.rows[0]?.at ?? undefined;
  }
}
