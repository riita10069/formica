import { randomUUID } from "node:crypto";
import type { FormicaEvent } from "@formica/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { inject } from "vitest";
import { createPool, migrate, PostgresEventStore } from "../src/index.ts";

const pool = createPool({ connectionString: inject("pgUrl") });
const schema = "formica_stores_test";
const store = new PostgresEventStore(pool, schema);
beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(() => pool.end());

const event = (id: string): FormicaEvent => ({ id, source: "github", type: "github.pull_request.closed", occurredAt: "2026-11-24T00:00:00Z", actor: { kind: "person", github: "alice" }, refs: {} });

describe("PostgresEventStore", () => {
  it("indexes events and reactions once each and finds the task waiting for a key", async () => {
    const id = randomUUID();
    const start = new Date().toISOString();
    await store.put(event(id));
    await store.put(event(id));
    expect((await store.get(id))?.id).toBe(id);
    await store.record(event(id));
    await store.record(event(id));
    expect((await store.since(start, 10)).filter((e) => e.id === id)).toHaveLength(1);
    await store.expect(`ci:${id}`, { sessionId: "pub-1", taskId: 3, signalKey: "ci-1" });
    expect(await store.find(`ci:${id}`)).toEqual({ sessionId: "pub-1", taskId: 3, signalKey: "ci-1" });
    expect(await store.find("missing")).toBeUndefined();
  });
});
