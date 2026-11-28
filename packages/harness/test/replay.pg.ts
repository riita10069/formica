import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTool, Harness, ToolResultEntry } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { createPool, LeaseManager, migrate, PostgresStorage } from "@formica/storage-postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";

const pool = createPool({ connectionString: inject("pgUrl"), max: 20 });
const schema = "formica_replay_test";
const leases = new LeaseManager({ pool, schema, ttlMs: 300 });
beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(() => pool.end());

describe("a tool call cut off by a dead pod", () => {
  it("runs again on the next pod only when the tool is replay-safe; otherwise the model gets an interrupted result", async () => {
    const runs = { safe: 0, unsafe: 0 };
    const hang = new Promise<never>(() => undefined);
    const firstPod = { alive: true };
    const tool = (name: "safe" | "unsafe") =>
      defineTool({
        name: `${name}_tool`,
        description: name,
        parameters: obj({}),
        ...(name === "safe" ? { replay: "safe" as const } : {}),
        execute: async () => {
          runs[name]++;
          // 最初の Pod では呼び出しの途中で止まったまま、Pod が死んだことにする。
          if (firstPod.alive) await hang;
          return { output: [{ type: "text" as const, text: `${name} done` }] };
        },
      });
    const faux = fauxProvider({ provider: `faux-replay-${randomUUID()}` });
    const models = createModels();
    models.setProvider(faux.provider);
    const model = { provider: faux.provider.id, modelId: faux.getModel().id };
    const open = async (sessionId: string, holder: string) => {
      const registry = createRegistry();
      registry.install(defineExtension({ name: "t", tools: [tool("safe"), tool("unsafe")] }));
      let lease = await leases.acquire(sessionId, holder);
      for (let i = 0; i < 50 && lease === undefined; i++) {
        await new Promise((r) => setTimeout(r, 50));
        lease = await leases.acquire(sessionId, holder);
      }
      const storage = await PostgresStorage.open({ pool, schema, sessionId, lease: { manager: leases, lease: lease! } });
      return Harness.open(storage, { models, registry }, context);
    };
    for (const name of ["safe", "unsafe"] as const) {
      const sessionId = `replay-${name}-${randomUUID()}`;
      firstPod.alive = true;
      faux.setResponses([fauxAssistantMessage(fauxToolCall(`${name}_tool`, {}), { stopReason: "toolUse" }), fauxAssistantMessage("ok")]);
      const first = await open(sessionId, "pod-a");
      const root = await (await first.root(context, { agent: { model } })).submit({ type: "input", content: "go" }, context);
      void root;
      // 遅い runner では、最初のモデルの答えから道具が動き出すまでに数秒かかる。
      for (let i = 0; i < 750 && runs[name] === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(runs[name]).toBe(1);
      // 最初の Pod は閉じずに死んだことにし、lease が切れたあとで別の Pod が同じ session を開いて続ける。
      firstPod.alive = false;
      const second = await open(sessionId, "pod-b");
      second.resume();
      const conversation = await second.root(context);
      await conversation.waitForIdle(context);
      const { items } = await conversation.entries({ order: "ascending" }, 100, undefined, context);
      const result = items.filter((e) => ToolResultEntry.is(e)).map((e) => JSON.stringify(e.model));
      if (name === "safe") {
        expect(runs.safe).toBe(2);
        expect(result.join("")).toContain("safe done");
      } else {
        expect(runs.unsafe).toBe(1);
        expect(result.join("")).toContain("interrupted");
      }
      await second.close(context);
    }
  });
});
