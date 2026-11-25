import type { CorrelationStore, EventStore, FormicaEvent, ReactionStore } from "@formica/core";
import type { Pool } from "pg";
import { quoteIdent } from "./migrations.ts";

export class PostgresEventStore implements EventStore, ReactionStore, CorrelationStore {
  readonly #pool: Pool;
  readonly #s: string;

  constructor(pool: Pool, schema: string) {
    this.#pool = pool;
    this.#s = quoteIdent(schema);
  }

  async put(event: FormicaEvent): Promise<void> {
    await this.#pool.query(`INSERT INTO ${this.#s}.events (id, event, occurred_at) VALUES ($1, $2, $3) ON CONFLICT (id) DO NOTHING`, [
      event.id,
      JSON.stringify(event),
      new Date(event.occurredAt),
    ]);
  }

  async get(id: string): Promise<FormicaEvent | undefined> {
    const result = await this.#pool.query<{ event: string }>(`SELECT event FROM ${this.#s}.events WHERE id = $1`, [id]);
    const row = result.rows[0];
    return row === undefined ? undefined : (JSON.parse(row.event) as FormicaEvent);
  }

  async record(event: FormicaEvent): Promise<void> {
    await this.#pool.query(`INSERT INTO ${this.#s}.reactions (event_id, event) VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING`, [
      event.id,
      JSON.stringify(event),
    ]);
  }

  async since(at: string, limit: number, offset = 0, until?: string): Promise<readonly FormicaEvent[]> {
    const result = await this.#pool.query<{ event: string }>(
      `SELECT event FROM ${this.#s}.reactions WHERE recorded_at >= $1 AND ($4::timestamptz IS NULL OR recorded_at < $4) ORDER BY recorded_at, event_id LIMIT $2 OFFSET $3`,
      [new Date(at), limit, offset, until === undefined ? null : new Date(until)],
    );
    return result.rows.map((row) => JSON.parse(row.event) as FormicaEvent);
  }

  async expect(key: string, target: { sessionId: string; taskId: number; signalKey: string }): Promise<void> {
    await this.#pool.query(
      `INSERT INTO ${this.#s}.correlations (key, session_id, task_id, signal_key) VALUES ($1, $2, $3, $4)
       ON CONFLICT (key) DO UPDATE SET session_id = excluded.session_id, task_id = excluded.task_id, signal_key = excluded.signal_key`,
      [key, target.sessionId, target.taskId, target.signalKey],
    );
  }

  async find(key: string): Promise<{ sessionId: string; taskId: number; signalKey: string } | undefined> {
    const result = await this.#pool.query<{ session_id: string; task_id: number; signal_key: string }>(
      `SELECT session_id, task_id, signal_key FROM ${this.#s}.correlations WHERE key = $1`,
      [key],
    );
    const row = result.rows[0];
    return row === undefined ? undefined : { sessionId: row.session_id, taskId: Number(row.task_id), signalKey: row.signal_key };
  }
}
