import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createPool, migrate, PostgresMemoryStore } from "../src/index.ts";

const pool = createPool({ connectionString: inject("pgUrl") });
const schema = "formica_memory_test";
const store = new PostgresMemoryStore(pool, schema);
beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(() => pool.end());

describe("PostgresMemoryStore", () => {
  it("keeps notes per repository across sessions and finds them by words", async () => {
    const repo = `acme/${randomUUID()}`;
    await store.retain({ repo, note: "tests need PGHOST set", sourceSession: "builder-1" });
    await store.retain({ repo, note: "use pnpm, not npm", sourceSession: "builder-2" });
    await store.retain({ repo: "other/repo", note: "unrelated", sourceSession: "builder-3" });
    expect((await store.recall(repo, undefined, 10)).map((n) => n.note)).toEqual(["use pnpm, not npm", "tests need PGHOST set"]);
    expect((await store.recall(repo, "pnpm", 10)).map((n) => n.note)).toEqual(["use pnpm, not npm"]);
    // LIKE の特殊文字は文字として扱う。
    expect(await store.recall(repo, "%", 10)).toEqual([]);
  });

  it("retires older copies of the same lesson and stale lessons, and keeps them out of recall", async () => {
    const repo = `acme/${randomUUID()}`;
    await store.retain({ repo, note: "Run tests with CI=1", sourceSession: "builder-1" });
    await store.retain({ repo, note: "run  tests with ci=1", sourceSession: "builder-2" });
    await store.retain({ repo, note: "the old build used make", sourceSession: "builder-3" });
    await pool.query(`UPDATE ${schema}.memories SET created_at = now() - interval '200 days' WHERE repo = $1 AND note = $2`, [repo, "the old build used make"]);
    expect(await store.consolidate(repo, { maxAgeDays: 90 })).toEqual({ retired: 2 });
    expect((await store.recall(repo, undefined, 10)).map((n) => n.note)).toEqual(["run  tests with ci=1"]);
    // 退かせた覚え書きは消さずに残る。
    expect((await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM ${schema}.memories WHERE repo = $1`, [repo])).rows[0]!.n).toBe(3);
  });
});
