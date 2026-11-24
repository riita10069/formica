import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { AssistantEntry, createRegistry, Harness } from "@earendil-works/pi-durable";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createPool, LeaseLost, LeaseManager, migrate, PostgresStorage } from "../src/index.ts";

const pool = createPool({ connectionString: inject("pgUrl") });
const schema = "formica_lease_test";
const leases = new LeaseManager({ pool, schema, ttlMs: 60_000 });

beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(() => pool.end());

const expire = (sessionId: string) =>
  pool.query(`UPDATE ${schema}.leases SET expires_at = now() - interval '1 second' WHERE session_id = $1`, [sessionId]);

describe("LeaseManager", () => {
  it("lets only one holder write a session at a time", async () => {
    const sessionId = randomUUID();
    const a = await leases.acquire(sessionId, "pod-a");
    expect(a).toBeDefined();
    expect(await leases.acquire(sessionId, "pod-b")).toBeUndefined();
    expect(await leases.renew(a!)).toBe(true);
  });

  it("fences out the old holder once another one took the expired lease", async () => {
    const sessionId = randomUUID();
    const a = (await leases.acquire(sessionId, "pod-a"))!;
    const storageA = await PostgresStorage.open({ pool, schema, sessionId, lease: { manager: leases, lease: a } });
    const id = await storageA.mintId();
    await expire(sessionId);
    const b = (await leases.acquire(sessionId, "pod-b"))!;
    expect(b.token).toBeGreaterThan(a.token);
    expect(await leases.renew(a)).toBe(false);
    const write = {
      type: "conversation" as const,
      value: { id, createdAt: Date.now() } as never,
    };
    await expect(storageA.commit([[write]], () => undefined, context)).rejects.toBeInstanceOf(LeaseLost);
  });

  it("refuses commits from a storage opened without a lease", async () => {
    const storage = await PostgresStorage.open({ pool, schema, sessionId: randomUUID() });
    await expect(storage.commit([[]], () => undefined, context)).rejects.toThrow(/without a lease/);
  });
});

describe("Harness on PostgresStorage", () => {
  it("resumes a session in another process after the first one died without closing", async () => {
    const faux = fauxProvider({ provider: "faux-lease" });
    const models = createModels();
    models.setProvider(faux.provider);
    const model = { provider: "faux-lease", modelId: faux.getModel().id };
    const sessionId = randomUUID();

    const a = (await leases.acquire(sessionId, "pod-a"))!;
    const first = await Harness.open(
      await PostgresStorage.open({ pool, schema, sessionId, lease: { manager: leases, lease: a } }),
      { models, registry: createRegistry() },
      context,
    );
    faux.setResponses([fauxAssistantMessage("first answer")]);
    const root = await first.root(context, { agent: { model } });
    const settled = await (await root.submit({ type: "input", content: "hello", requestId: "r1" }, context)).wait(context);
    expect(settled.status).toBe("done");
    // pod-a は close せずに落ちたことにする。lease の更新が止まり、期限が切れる。
    await expire(sessionId);

    const b = (await leases.acquire(sessionId, "pod-b"))!;
    const second = await Harness.open(
      await PostgresStorage.open({ pool, schema, sessionId, lease: { manager: leases, lease: b } }),
      { models, registry: createRegistry() },
      context,
    );
    const reopened = await second.root(context);
    expect(reopened.id).toBe(root.id);
    const again = await reopened.submit({ type: "input", content: "hello", requestId: "r1" }, context);
    // 同じ requestId は前の Pod が受け付けた submission を返し、二度は答えない。
    expect(again.id).toBe((await root.submit({ type: "input", content: "x", requestId: "r1" }, context)).id);
    faux.setResponses([fauxAssistantMessage("second answer")]);
    const next = await (await reopened.submit({ type: "input", content: "again", requestId: "r2" }, context)).wait(context);
    expect(next.status).toBe("done");
    if (next.status === "done" && next.type === "input") {
      const entry = await reopened.commit((tx) => tx.entry(AssistantEntry, next.answer), context);
      expect(JSON.stringify(entry)).toContain("second answer");
    }
    await second.close(context);
    await first.close(context).catch(() => undefined);
  });
});
