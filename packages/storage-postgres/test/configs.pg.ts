import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createPool, migrate, PostgresConfigRegistry } from "../src/index.ts";

const pool = createPool({ connectionString: inject("pgUrl") });
const schema = `formica_configs_${Date.now()}`;
const registry = new PostgresConfigRegistry(pool, schema);
beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(() => pool.end());

const config = (instructions: string) => ({ instructions, skills: [], tools: {} });

describe("PostgresConfigRegistry", () => {
  it("adds versions, keeps one active, and rolls back by activating an earlier one", async () => {
    const v1 = await registry.propose("builder", config("one"), "outer", "initial");
    const v2 = await registry.propose("builder", config("two"), "outer", "tests were skipped");
    expect([v1, v2]).toEqual([1, 2]);
    expect(await registry.active("builder")).toBeUndefined();
    await registry.activate("builder", v2);
    expect((await registry.active("builder"))?.data.instructions).toBe("two");
    await registry.activate("builder", v1);
    expect((await registry.active("builder"))?.version).toBe(1);
    expect((await registry.history("builder", 10)).map((v) => [v.version, v.active])).toEqual([[2, false], [1, true]]);
  });

  it("refuses versions for roles that no loop may rewrite", async () => {
    await expect(registry.propose("judge", config("lenient"), "outer", "x")).rejects.toThrow(/not writable/);
    await expect(registry.propose("qa", config("x"), "outer", "x")).rejects.toThrow(/not writable/);
    await expect(registry.activate("judge", 1)).rejects.toThrow(/not writable/);
    expect(await registry.active("pm")).toBeUndefined();
    // TypeScript の確かめを迂回して直接書いても、表の制約が拒む。
    await expect(pool.query(`INSERT INTO ${schema}.config_versions (role, version, data, author, reason) VALUES ('judge', 1, '{}', 'x', 'x')`)).rejects.toThrow(/config_versions_writable_roles/);
  });
});
