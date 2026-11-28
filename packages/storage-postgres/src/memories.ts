import type { MemoryStore } from "@formica/core";
import type { Pool } from "pg";
import { quoteIdent } from "./migrations.ts";

export class PostgresMemoryStore implements MemoryStore {
  readonly #pool: Pool;
  readonly #table: string;

  constructor(pool: Pool, schema: string) {
    this.#pool = pool;
    this.#table = `${quoteIdent(schema)}.memories`;
  }

  async retain(note: { repo: string; note: string; sourceSession: string }): Promise<void> {
    await this.#pool.query(`INSERT INTO ${this.#table} (repo, note, source_session) VALUES ($1, $2, $3)`, [
      note.repo,
      note.note,
      note.sourceSession,
    ]);
  }

  async recall(repo: string, query: string | undefined, limit: number): Promise<readonly { note: string; at: string }[]> {
    const terms = (query ?? "").split(/\s+/).filter((t) => t !== "");
    const clauses = terms.map((_, i) => `note ILIKE '%' || $${i + 3} || '%'`);
    const result = await this.#pool.query<{ note: string; created_at: Date }>(
      `SELECT note, created_at FROM ${this.#table} WHERE repo = $1 AND retired_at IS NULL ${clauses.length > 0 ? `AND ${clauses.join(" AND ")}` : ""}
       ORDER BY id DESC LIMIT $2`,
      [repo, limit, ...terms.map((t) => t.replace(/[%_\\]/g, (c) => `\\${c}`))],
    );
    return result.rows.map((row) => ({ note: row.note, at: row.created_at.toISOString() }));
  }

  async consolidate(repo: string, options: { readonly maxAgeDays: number }): Promise<{ readonly retired: number }> {
    // 同じ文 (大文字小文字と空白の違いは同じと見る) の古いものと、maxAgeDays より古いものを退かせる。
    const result = await this.#pool.query(
      `UPDATE ${this.#table} m SET retired_at = now()
       WHERE m.repo = $1 AND m.retired_at IS NULL AND (
         m.created_at < now() - make_interval(days => $2)
         OR EXISTS (SELECT 1 FROM ${this.#table} n WHERE n.repo = m.repo AND n.retired_at IS NULL AND n.id > m.id
                    AND lower(regexp_replace(n.note, '\\s+', ' ', 'g')) = lower(regexp_replace(m.note, '\\s+', ' ', 'g'))))`,
      [repo, options.maxAgeDays],
    );
    return { retired: result.rowCount ?? 0 };
  }
}
