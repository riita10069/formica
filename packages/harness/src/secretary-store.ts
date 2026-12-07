import { randomInt } from "node:crypto";
import { isMime, type Entry, type Mime, type Part, type Saved, type Store, type Summary } from "pi-optchat/core";
import type { Pool } from "pg";

/**
 * secretary の OptChat の記憶を PostgreSQL に置く Store。OptChat は本文を同期で読むので、開くときに一人分の発言と要約の本文を
 * すべて読み込み、手元に持つ。書き込みは Memory が順に待つので、書けたあとで手元にも足す。同じ session を二つの Pod が開いても、
 * 発言の番号の主キーが二つ目の書き込みを断る。
 */
export class PostgresOptChatStore implements Store {
  readonly #pool: Pool;
  readonly #schema: string;
  readonly #sessionId: string;
  readonly #texts = new Map<number, string>();
  readonly #summaries = new Map<string, string>();

  constructor(pool: Pool, schema: string, sessionId: string) {
    this.#pool = pool;
    this.#schema = `"${schema.replace(/"/g, '""')}"`;
    this.#sessionId = sessionId;
  }

  async load(): Promise<Saved> {
    const log = await this.#pool.query<{ i: number; meta: string; text: string }>(`SELECT i, meta, text FROM ${this.#schema}.secretary_log WHERE session_id = $1 ORDER BY i`, [this.#sessionId]);
    const tree = await this.#pool.query<{ l: number; i: number; size: number; text: string }>(`SELECT l, i, size, text FROM ${this.#schema}.secretary_tree WHERE session_id = $1`, [this.#sessionId]);
    const view = await this.#pool.query<{ json: string }>(`SELECT json FROM ${this.#schema}.secretary_view WHERE session_id = $1`, [this.#sessionId]);
    this.#texts.clear();
    this.#summaries.clear();
    for (const row of log.rows) this.#texts.set(row.i, row.text);
    for (const row of tree.rows) this.#summaries.set(`${row.l}/${row.i}`, row.text);
    return {
      entries: log.rows.map((row) => ({ ...(JSON.parse(row.meta) as object), i: row.i })),
      tree: tree.rows.map((row) => ({ l: row.l, i: row.i, size: row.size })),
      ...(view.rows[0] === undefined ? {} : { view: view.rows[0].json }),
    };
  }

  text(i: number): string {
    return decode(this.#texts.get(i), `message ${i}`);
  }

  summary({ l, i }: Part): string {
    return decode(this.#summaries.get(`${l}/${i}`), `summary ${l}/${i}`);
  }

  async append(entry: Entry): Promise<void> {
    const { text, ...meta } = entry;
    const stored = JSON.stringify(text);
    const result = await this.#pool.query(`INSERT INTO ${this.#schema}.secretary_log (session_id, i, meta, text) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [this.#sessionId, entry.i, JSON.stringify(meta), stored]);
    if ((result.rowCount ?? 0) === 0) throw new Error(`Someone else already saved message ${entry.i}; nothing was written.`);
    this.#texts.set(entry.i, stored);
  }

  async appendNode(node: Summary): Promise<void> {
    const stored = JSON.stringify(node.text);
    await this.#pool.query(
      `INSERT INTO ${this.#schema}.secretary_tree (session_id, l, i, size, text) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (session_id, l, i) DO UPDATE SET size = EXCLUDED.size, text = EXCLUDED.text`,
      [this.#sessionId, node.l, node.i, node.size, stored],
    );
    this.#summaries.set(`${node.l}/${node.i}`, stored);
  }

  async saveView(view: string): Promise<void> {
    await this.#pool.query(`INSERT INTO ${this.#schema}.secretary_view (session_id, json) VALUES ($1, $2) ON CONFLICT (session_id) DO UPDATE SET json = EXCLUDED.json`, [this.#sessionId, view]);
  }

  async putImage(name: string, mimeType: Mime, data: Uint8Array): Promise<void> {
    await this.#pool.query(
      `INSERT INTO ${this.#schema}.secretary_images (session_id, name, mime, data) VALUES ($1, $2, $3, $4) ON CONFLICT (session_id, name) DO UPDATE SET mime = EXCLUDED.mime, data = EXCLUDED.data`,
      [this.#sessionId, name, mimeType, Buffer.from(data)],
    );
  }

  async image(name: string): Promise<{ mimeType: Mime; data: Uint8Array } | undefined> {
    const row = (await this.#pool.query<{ mime: string; data: Buffer }>(`SELECT mime, data FROM ${this.#schema}.secretary_images WHERE session_id = $1 AND name = $2`, [this.#sessionId, name])).rows[0];
    return row !== undefined && isMime(row.mime) ? { mimeType: row.mime, data: new Uint8Array(row.data) } : undefined;
  }
}

/** 本文は JSON の文字列で置く。無い本文は投げる。OptChat は書き終えた本文しか読まない。 */
function decode(stored: string | undefined, what: string): string {
  if (stored === undefined) throw new Error(`No ${what} in this store.`);
  const text: unknown = JSON.parse(stored);
  if (typeof text !== "string") throw new Error(`Invalid ${what} in this store.`);
  return text;
}

/**
 * 話す人ではなく formica が会話に入れた知らせ。予定の時刻が来たときの [Schedule] と、triage と入口からの [formica]。会話の
 * 記録では話す人の発言と同じ user の行になるので、頭の印で分ける。
 */
export const isNote = (text: string): boolean => /^\[(Schedule|formica)\] /.test(text);

/**
 * 話す場所が読む、会話の発言。i は記録の番号で、after より後の発言だけを古い順に返す。道具の呼び出しと結果は返さない。kind は
 * 話す人の user、secretary の talk、formica の知らせの note。next は次に after に渡す番号で、読み飛ばした道具の行も越える。
 */
export async function chatSince(
  pool: Pool,
  schema: string,
  sessionId: string,
  after: number,
  limit = 100,
): Promise<{ readonly messages: readonly { readonly i: number; readonly kind: string; readonly date: string; readonly text: string }[]; readonly next: number }> {
  const rows = await pool.query<{ i: number; meta: string; text: string }>(
    `SELECT i, meta, text FROM "${schema.replace(/"/g, '""')}".secretary_log WHERE session_id = $1 AND i > $2 ORDER BY i LIMIT $3`,
    [sessionId, after, limit],
  );
  const out: { i: number; kind: string; date: string; text: string }[] = [];
  for (const row of rows.rows) {
    const meta = JSON.parse(row.meta) as { kind?: string; date?: string };
    if (meta.kind !== "user" && meta.kind !== "talk") continue;
    const text = decode(row.text, `message ${row.i}`);
    out.push({ i: row.i, kind: meta.kind === "user" && isNote(text) ? "note" : meta.kind, date: meta.date ?? "", text });
  }
  return { messages: out, next: rows.rows.at(-1)?.i ?? after };
}

/** 記録の最後の番号。まだ何も無ければ -1。 */
export async function lastIndex(pool: Pool, schema: string, sessionId: string): Promise<number> {
  const row = (await pool.query<{ i: number | null }>(`SELECT max(i) AS i FROM "${schema.replace(/"/g, '""')}".secretary_log WHERE session_id = $1`, [sessionId])).rows[0];
  return row?.i ?? -1;
}

/** 確かめを待つ頼みが待つ時間。過ぎた code に yes と打っても送らない。 */
export const PENDING_TTL_MS = 60 * 60_000;
/** 送った頼みを数える幅。固定層の secretary.maxRequestsPerDay は、この幅に送れる数。 */
export const REQUEST_WINDOW_MS = 24 * 60 * 60_000;
/** code の文字。読み違えやすい 0、1、i、l、o は使わない。 */
const CODE_LETTERS = "abcdefghjkmnpqrstuvwxyz23456789";
const CODE_LENGTH = 6;
/** 話す人が打つ確かめの発言。yes と code だけで、前後の空白と大文字小文字は問わない。 */
export const CONFIRMATION = new RegExp(`^yes\\s+([${CODE_LETTERS}]{${CODE_LENGTH}})$`, "i");

/** 確かめを待つ頼みの置き場。ask_formica が置き、話す人の yes を受けた入口が取り出す。 */
export interface PendingRequests {
  /** 頼みを置き、話す人が yes のあとに打つ code を返す。 */
  add(sessionId: string, repo: string, request: string): Promise<string>;
  /**
   * 期限の内のまだ送っていない頼みを、送ったことにして返す。code が無いか期限を過ぎていれば unknown、REQUEST_WINDOW_MS の間に
   * cap の数をもう送っていれば capped を返し、どちらも何も変えない。
   */
  claim(sessionId: string, code: string, eventId: string, cap: number): Promise<{ readonly repo: string; readonly request: string } | "unknown" | "capped">;
  /** 送れなかった頼みを、また送れるように戻す。 */
  release(sessionId: string, code: string, eventId: string): Promise<void>;
}

export class PostgresPendingRequests implements PendingRequests {
  readonly #pool: Pool;
  readonly #table: string;

  constructor(pool: Pool, schema: string) {
    this.#pool = pool;
    this.#table = `"${schema.replace(/"/g, '""')}".secretary_pending`;
  }

  async add(sessionId: string, repo: string, request: string): Promise<string> {
    // code は session ごとに一意にする。重なれば引き直す。
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = Array.from({ length: CODE_LENGTH }, () => CODE_LETTERS[randomInt(CODE_LETTERS.length)]).join("");
      const result = await this.#pool.query(`INSERT INTO ${this.#table} (session_id, code, repo, request) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [sessionId, code, repo, request]);
      if ((result.rowCount ?? 0) === 1) return code;
    }
    throw new Error("Could not find a free confirmation code.");
  }

  async claim(sessionId: string, code: string, eventId: string, cap: number): Promise<{ readonly repo: string; readonly request: string } | "unknown" | "capped"> {
    const fresh = `created > now() - make_interval(secs => ${PENDING_TTL_MS / 1000})`;
    const found = await this.#pool.query(`SELECT 1 FROM ${this.#table} WHERE session_id = $1 AND code = $2 AND sent IS NULL AND ${fresh}`, [sessionId, code.toLowerCase()]);
    if ((found.rowCount ?? 0) === 0) return "unknown";
    const sent = await this.#pool.query<{ n: string }>(`SELECT count(*) AS n FROM ${this.#table} WHERE session_id = $1 AND sent_at > now() - make_interval(secs => ${REQUEST_WINDOW_MS / 1000})`, [sessionId]);
    if (Number(sent.rows[0]?.n ?? 0) >= cap) return "capped";
    // 同じ code の yes が二つ並んで届いても、送ったことにできるのは一つだけ。
    const claimed = await this.#pool.query<{ repo: string; request: string }>(
      `UPDATE ${this.#table} SET sent = $3, sent_at = now() WHERE session_id = $1 AND code = $2 AND sent IS NULL AND ${fresh} RETURNING repo, request`,
      [sessionId, code.toLowerCase(), eventId],
    );
    return claimed.rows[0] ?? "unknown";
  }

  async release(sessionId: string, code: string, eventId: string): Promise<void> {
    await this.#pool.query(`UPDATE ${this.#table} SET sent = NULL, sent_at = NULL WHERE session_id = $1 AND code = $2 AND sent = $3`, [sessionId, code.toLowerCase(), eventId]);
  }
}
