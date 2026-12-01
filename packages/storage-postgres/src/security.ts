import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { AUDIT_CANONICAL, AUDIT_GENESIS, quoteIdent } from "./migrations.ts";

/** 監査の記録の一行。id と時刻と鎖の hash は、データベースの trigger が決める。 */
export interface AuditEntry {
  readonly sessionId?: string;
  readonly role: string;
  readonly kind: string;
  readonly subject?: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly policyVersion?: string;
}

export interface AuditRow extends Required<Omit<AuditEntry, "sessionId" | "policyVersion">> {
  readonly id: number;
  readonly at: Date;
  readonly sessionId: string | null;
  readonly policyVersion: string | null;
  readonly prevHash: string;
  readonly hash: string;
}

/** 鎖を確かめた結果。head は最後の行の hash で、外に写しておけば、鎖ごと作り直されたことにも気づける。 */
export type AuditVerification =
  | { readonly ok: true; readonly rows: number; readonly head: string }
  | { readonly ok: false; readonly rows: number; readonly brokenAt: number; readonly reason: string };

/**
 * 足すことしかできない監査の記録。境界の部品は、ツール呼び出しの判定、認証の proxy が通した書き込みと断った書き込み、push の
 * 許しと取り消し、停止を、ここに残す。行は trigger が前の行の hash とつなぐので、どこかの行を書き換えたり消したりすると verify
 * が見つける。
 */
export class PostgresAuditLog {
  readonly #pool: Pool;
  readonly #table: string;

  constructor(pool: Pool, schema: string) {
    this.#pool = pool;
    this.#table = `${quoteIdent(schema)}.audit_log`;
  }

  async append(entry: AuditEntry): Promise<void> {
    await this.#pool.query(`INSERT INTO ${this.#table} (id, at, session_id, role, kind, subject, detail, policy_version, prev_hash, hash) VALUES (0, now(), $1, $2, $3, $4, $5, $6, '', '')`, [
      entry.sessionId ?? null,
      entry.role,
      entry.kind,
      entry.subject ?? "",
      JSON.stringify(entry.detail ?? {}),
      entry.policyVersion ?? null,
    ]);
  }

  /** session の行を古い順に読む。respond が、その session の出した PR と push を拾うのに使う。 */
  async ofSession(sessionId: string, kinds?: readonly string[]): Promise<AuditRow[]> {
    const rows = await this.#pool.query<RawRow>(
      `SELECT id, at, session_id, role, kind, subject, detail, policy_version, prev_hash, hash FROM ${this.#table} WHERE session_id = $1 ${kinds === undefined ? "" : "AND kind = ANY($2)"} ORDER BY id`,
      kinds === undefined ? [sessionId] : [sessionId, kinds],
    );
    return rows.rows.map(rowOf);
  }

  /**
   * 鎖を初めから作り直して確かめる。行の文字列はデータベースが列から作り直し、hash はこの process が計算する。trigger の関数が
   * 差し替えられて偽の hash を書いても、ここで合わなくなる。
   */
  async verify(): Promise<AuditVerification> {
    const rows = await this.#pool.query<{ id: string; prev_hash: string; hash: string; canonical: string }>(`SELECT id, prev_hash, hash, ${AUDIT_CANONICAL} AS canonical FROM ${this.#table} ORDER BY id`);
    let prev = AUDIT_GENESIS;
    let expected = 1;
    for (const row of rows.rows) {
      const id = Number(row.id);
      if (id !== expected) return { ok: false, rows: rows.rows.length, brokenAt: id, reason: `row ${expected} is missing` };
      if (row.prev_hash !== prev) return { ok: false, rows: rows.rows.length, brokenAt: id, reason: "the previous hash does not match the row before it" };
      const hash = createHash("sha256").update(prev + row.canonical, "utf8").digest("hex");
      if (hash !== row.hash) return { ok: false, rows: rows.rows.length, brokenAt: id, reason: "the row does not match its hash" };
      prev = hash;
      expected++;
    }
    return { ok: true, rows: rows.rows.length, head: prev };
  }
}

interface RawRow {
  id: string;
  at: Date;
  session_id: string | null;
  role: string;
  kind: string;
  subject: string;
  detail: Record<string, unknown>;
  policy_version: string | null;
  prev_hash: string;
  hash: string;
}

const rowOf = (r: RawRow): AuditRow => ({
  id: Number(r.id),
  at: r.at,
  sessionId: r.session_id,
  role: r.role,
  kind: r.kind,
  subject: r.subject,
  detail: r.detail,
  policyVersion: r.policy_version,
  prevHash: r.prev_hash,
  hash: r.hash,
});

/** 取り消し。session か役割ごとに、人が外すまで続く。 */
export interface Revocation {
  readonly id: number;
  readonly kind: "session" | "role";
  readonly subject: string;
  readonly reason: string;
}

/** 生きている push の許し。 */
export interface Grant {
  readonly id: number;
  readonly sessionId: string;
  readonly role: string;
  readonly repo: string;
  readonly refPrefix: string;
  readonly expiresAt: Date;
  readonly revokedAt: Date | null;
}

/**
 * 作業に結び付けた push の許しと取り消し。builder は持った Issue の branch の許しを足し、手放すときに終える。認証の proxy は
 * 生きている許しと取り消しを読み、人は respond で session の許しを取り消す。
 */
export class PostgresGrantStore {
  readonly #pool: Pool;
  readonly #schema: string;

  constructor(pool: Pool, schema: string) {
    this.#pool = pool;
    this.#schema = quoteIdent(schema);
  }

  /** session に、repo の ref の許しを足す。同じ session の同じ ref の生きている許しがあれば、期限だけを延ばす代わりに足し直す。 */
  async grant(input: { readonly sessionId: string; readonly role: string; readonly repo: string; readonly refPrefixes: readonly string[]; readonly ttlMs: number }): Promise<void> {
    for (const ref of input.refPrefixes) {
      await this.#pool.query(
        `INSERT INTO ${this.#schema}.grants (session_id, role, repo, ref_prefix, expires_at) VALUES ($1, $2, $3, $4, clock_timestamp() + ($5 || ' milliseconds')::interval)`,
        [input.sessionId, input.role, input.repo, ref, String(Math.max(1, Math.round(input.ttlMs)))],
      );
    }
  }

  /** session の repo の許しを終える。refPrefix を渡せば、その ref の許しだけを終える。 */
  async end(input: { readonly sessionId: string; readonly repo?: string; readonly refPrefix?: string }): Promise<number> {
    const result = await this.#pool.query(
      `UPDATE ${this.#schema}.grants SET revoked_at = clock_timestamp() WHERE session_id = $1 AND revoked_at IS NULL AND ($2::text IS NULL OR repo = $2) AND ($3::text IS NULL OR ref_prefix = $3)`,
      [input.sessionId, input.repo ?? null, input.refPrefix ?? null],
    );
    return result.rowCount ?? 0;
  }

  /**
   * role が repo の ref に push してよいか。生きている許しの ref_prefix が ref と同じか、ref_prefix が / で終わり ref がその下に
   * あるときに通す。sessionId を渡せば、その session の許しだけを見る。
   */
  async allows(role: string, repo: string, ref: string, sessionId?: string): Promise<boolean> {
    const rows = await this.#pool.query(
      `SELECT 1 FROM ${this.#schema}.grants g
       WHERE g.role = $1 AND g.repo = $2 AND g.revoked_at IS NULL AND g.expires_at > clock_timestamp()
         AND (g.ref_prefix = $3 OR (right(g.ref_prefix, 1) = '/' AND left($3, length(g.ref_prefix)) = g.ref_prefix))
         AND ($4::text IS NULL OR g.session_id = $4)
         AND NOT EXISTS (SELECT 1 FROM ${this.#schema}.revocations r WHERE r.lifted_at IS NULL AND ((r.kind = 'session' AND r.subject = g.session_id) OR (r.kind = 'role' AND r.subject = g.role)))
       LIMIT 1`,
      [role, repo, ref, sessionId ?? null],
    );
    return (rows.rowCount ?? 0) > 0;
  }

  /** session の許しを、終えたものも含めて読む。respond が push した branch を拾うのに使う。 */
  async ofSession(sessionId: string): Promise<Grant[]> {
    const rows = await this.#pool.query<{ id: string; session_id: string; role: string; repo: string; ref_prefix: string; expires_at: Date; revoked_at: Date | null }>(
      `SELECT id, session_id, role, repo, ref_prefix, expires_at, revoked_at FROM ${this.#schema}.grants WHERE session_id = $1 ORDER BY id`,
      [sessionId],
    );
    return rows.rows.map((r) => ({ id: Number(r.id), sessionId: r.session_id, role: r.role, repo: r.repo, refPrefix: r.ref_prefix, expiresAt: r.expires_at, revokedAt: r.revoked_at }));
  }

  /** session か役割を取り消す。session なら、その許しも終える。 */
  async revoke(kind: "session" | "role", subject: string, reason: string): Promise<void> {
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      await client.query(`INSERT INTO ${this.#schema}.revocations (kind, subject, reason) VALUES ($1, $2, $3)`, [kind, subject, reason]);
      await client.query(
        `UPDATE ${this.#schema}.grants SET revoked_at = clock_timestamp() WHERE revoked_at IS NULL AND ${kind === "session" ? "session_id" : "role"} = $1`,
        [subject],
      );
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  /** 取り消しを外す。人が確かめ終えてから、役割をまた動かすときに使う。 */
  async lift(kind: "session" | "role", subject: string): Promise<void> {
    await this.#pool.query(`UPDATE ${this.#schema}.revocations SET lifted_at = clock_timestamp() WHERE kind = $1 AND subject = $2 AND lifted_at IS NULL`, [kind, subject]);
  }

  /** 生きている取り消し。after より新しい id のものだけを読めば、知らせを差分で受け取れる。 */
  async revocations(after = 0): Promise<Revocation[]> {
    const rows = await this.#pool.query<{ id: string; kind: "session" | "role"; subject: string; reason: string }>(
      `SELECT id, kind, subject, reason FROM ${this.#schema}.revocations WHERE lifted_at IS NULL AND id > $1 ORDER BY id`,
      [after],
    );
    return rows.rows.map((r) => ({ id: Number(r.id), kind: r.kind, subject: r.subject, reason: r.reason }));
  }
}
