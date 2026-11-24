import { OUTER_WRITABLE, type ConfigRegistry, type ConfigVersion, type Role, type RoleConfig } from "@formica/core";
import type { Pool } from "pg";
import { quoteIdent } from "./migrations.ts";

interface Row {
  role: Role;
  version: number;
  data: string;
  author: string;
  reason: string;
  active: boolean;
}

const toVersion = (row: Row): ConfigVersion => ({ ...row, data: JSON.parse(row.data) as RoleConfig });

export class PostgresConfigRegistry implements ConfigRegistry {
  readonly #pool: Pool;
  readonly #table: string;

  constructor(pool: Pool, schema: string) {
    this.#pool = pool;
    this.#table = `${quoteIdent(schema)}.config_versions`;
  }

  async active(role: Role): Promise<ConfigVersion | undefined> {
    // 書き換えられない役割の版は、表に何があっても有効にしない。
    if (!OUTER_WRITABLE.includes(role)) return undefined;
    const result = await this.#pool.query<Row>(`SELECT * FROM ${this.#table} WHERE role = $1 AND active`, [role]);
    return result.rows[0] === undefined ? undefined : toVersion(result.rows[0]);
  }

  async propose(role: Role, data: RoleConfig, author: string, reason: string): Promise<number> {
    if (!OUTER_WRITABLE.includes(role)) throw new Error(`The configuration of ${role} is not writable by any loop`);
    const result = await this.#pool.query<{ version: number }>(
      `INSERT INTO ${this.#table} (role, version, data, author, reason)
       SELECT $1, coalesce(max(version), 0) + 1, $2, $3, $4 FROM ${this.#table} WHERE role = $1
       RETURNING version`,
      [role, JSON.stringify(data), author, reason],
    );
    return result.rows[0]!.version;
  }

  async activate(role: Role, version: number): Promise<void> {
    if (!OUTER_WRITABLE.includes(role)) throw new Error(`The configuration of ${role} is not writable by any loop`);
    const client = await this.#pool.connect();
    try {
      await client.query("BEGIN");
      const exists = await client.query(`SELECT 1 FROM ${this.#table} WHERE role = $1 AND version = $2 FOR UPDATE`, [role, version]);
      if (exists.rowCount !== 1) throw new Error(`No version ${version} of ${role}`);
      await client.query(`UPDATE ${this.#table} SET active = false WHERE role = $1 AND active`, [role]);
      await client.query(`UPDATE ${this.#table} SET active = true WHERE role = $1 AND version = $2`, [role, version]);
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally {
      client.release();
    }
  }

  async history(role: Role, limit: number): Promise<readonly ConfigVersion[]> {
    const result = await this.#pool.query<Row>(`SELECT * FROM ${this.#table} WHERE role = $1 ORDER BY version DESC LIMIT $2`, [role, limit]);
    return result.rows.map(toVersion);
  }
}
