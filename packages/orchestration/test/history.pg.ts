import { Client, Connection } from "@temporalio/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { controlQueueOf, namespaceOf, runRoleWorker, SIGNALS, startDevServer, workflowIdOf } from "../src/index.ts";

// Temporal が continue-as-new を勧める履歴の長さを短くした dev server で、session の workflow が待ちの間も履歴を新しくすることを見る。
let server: Awaited<ReturnType<typeof startDevServer>>;
let connection: Connection;
const stop = new AbortController();
let worker: Promise<void>;

beforeAll(async () => {
  server = await startDevServer(["pm"], { dynamicConfig: ["limit.historyCount.suggestContinueAsNew=40"] });
  connection = await Connection.connect({ address: server.address });
  worker = runRoleWorker({ address: server.address, namespace: namespaceOf("pm"), role: "pm", control: { notify: () => Promise.resolve("sent") } as never, signal: stop.signal });
}, 120_000);

afterAll(async () => {
  stop.abort();
  await worker.catch(() => undefined);
  await connection?.close();
  await server?.stop();
});

describe("a session workflow that waits", () => {
  it("starts a new run before the history grows too long, while it is paused and the dispatcher keeps telling it about work", async () => {
    const client = new Client({ connection, namespace: namespaceOf("pm") });
    const sessionId = `pm-history-${Date.now()}`;
    const handle = await client.workflow.start("sessionWorkflow", { workflowId: workflowIdOf(sessionId), taskQueue: controlQueueOf("pm"), args: [{ sessionId, role: "pm", pending: false, paused: true }] });
    const first = (await handle.describe()).runId;
    for (let i = 0; i < 60; i++) await handle.signal(SIGNALS.work);
    const deadline = Date.now() + 30_000;
    let described = await handle.describe();
    while (Date.now() < deadline && described.runId === first) {
      await new Promise((r) => setTimeout(r, 200));
      described = await client.workflow.getHandle(workflowIdOf(sessionId)).describe();
    }
    expect(described.runId).not.toBe(first);
    expect(described.status.name).toBe("RUNNING");
    // 新しい run も止めたままで、仕事の知らせを覚えている。
    const state = await client.workflow.getHandle(workflowIdOf(sessionId)).query<{ state: string }>("state");
    expect(state.state).toBe("paused");
    await client.workflow.getHandle(workflowIdOf(sessionId)).signal(SIGNALS.stop, "the test is over");
  }, 90_000);
});
