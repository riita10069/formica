import { Client, Connection } from "@temporalio/client";
import { ApplicationFailure } from "@temporalio/common";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { controlQueueOf, namespaceOf, runRoleWorker, SEARCH_ATTRIBUTES, SIGNALS, startDevServer, workflowIdOf } from "../src/index.ts";

// Temporal が continue-as-new を勧める履歴の長さを短くした dev server で、session の workflow が待ちの間も履歴を新しくすることを見る。
let server: Awaited<ReturnType<typeof startDevServer>>;
let connection: Connection;
const stop = new AbortController();
let worker: Promise<void>;
const parked: string[] = [];
const parkCalls: string[] = [];
const unparked: string[] = [];
/** 外すときの park を待たせる。外している間に pause が届く場面を作る。 */
let holdUnpark: Promise<void> | undefined;

beforeAll(async () => {
  server = await startDevServer(["pm"], { dynamicConfig: ["limit.historyCount.suggestContinueAsNew=40"] });
  connection = await Connection.connect({ address: server.address });
  worker = runRoleWorker({ address: server.address, namespace: namespaceOf("pm"), role: "pm", control: { notify: () => Promise.resolve("sent"), park: async (input: { sessionId: string; parked?: boolean }) => {
      parkCalls.push(input.sessionId);
      if (input.sessionId.startsWith("pm-foreign")) throw ApplicationFailure.nonRetryable("not this role's session", "ForeignSession");
      if (input.parked === false) await holdUnpark;
      (input.parked === false ? unparked : parked).push(input.sessionId);
    } }, signal: stop.signal });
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
    // worker は試験の中で workflow を束ねてから受け始めるので、make check の並びの中では始まるまでに時間がかかる。query に
    // 答えるまで待ってから知らせを送る。
    for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
      if ((await handle.query<{ state: string }>("state").catch(() => undefined))?.state === "paused") break;
    }
    for (let i = 0; i < 60; i++) await handle.signal(SIGNALS.work);
    const deadline = Date.now() + 60_000;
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
    // 止めている間は Aurora の session に印を付け、continue-as-new のたびには付け直さない。続ければ外す。
    expect(parked.filter((id) => id === sessionId)).toHaveLength(1);
    await client.workflow.getHandle(workflowIdOf(sessionId)).signal(SIGNALS.resume);
    for (const until = Date.now() + 30_000; Date.now() < until && !unparked.includes(sessionId); ) await new Promise((r) => setTimeout(r, 200));
    expect(unparked).toContain(sessionId);
    await client.workflow.getHandle(workflowIdOf(sessionId)).signal(SIGNALS.stop, "the test is over");
  }, 150_000);

  it("starts a new run while its activity waits for a worker that never comes, and the new run asks for the work again", async () => {
    const client = new Client({ connection, namespace: namespaceOf("pm") });
    const sessionId = `pm-unserved-${Date.now()}`;
    // この試験の worker は control の queue だけを受けるので、drive の activity は誰にも配られずに待つ。
    const handle = await client.workflow.start("sessionWorkflow", { workflowId: workflowIdOf(sessionId), taskQueue: controlQueueOf("pm"), args: [{ sessionId, role: "pm", pending: true }] });
    const first = (await handle.describe()).runId;
    for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
      if ((await handle.query<{ state: string }>("state").catch(() => undefined))?.state === "queued") break;
    }
    for (let i = 0; i < 60; i++) await handle.signal(SIGNALS.work);
    const deadline = Date.now() + 60_000;
    let described = await handle.describe();
    while (Date.now() < deadline && described.runId === first) {
      await new Promise((r) => setTimeout(r, 200));
      described = await client.workflow.getHandle(workflowIdOf(sessionId)).describe();
    }
    expect(described.runId).not.toBe(first);
    expect(described.status.name).toBe("RUNNING");
    // 新しい run は、配られなかった仕事をもう一度頼んでいる。
    for (const until = Date.now() + 30_000; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
      if ((await client.workflow.getHandle(workflowIdOf(sessionId)).describe()).raw.pendingActivities?.length) break;
    }
    expect((await client.workflow.getHandle(workflowIdOf(sessionId)).describe()).raw.pendingActivities?.length).toBe(1);
    await client.workflow.getHandle(workflowIdOf(sessionId)).signal(SIGNALS.stop, "the test is over");
  }, 150_000);

  it("closes a session stopped while its activity was out, instead of carrying on in a new run that does not know it was stopped", async () => {
    const client = new Client({ connection, namespace: namespaceOf("pm") });
    const sessionId = `pm-stopped-${Date.now()}`;
    // この run の二百回目の drive の途中で止める。drive のあとの continue-as-new より先に閉じなければ、新しい run が動き続ける。
    const handle = await client.workflow.start("sessionWorkflow", { workflowId: workflowIdOf(sessionId), taskQueue: controlQueueOf("pm"), args: [{ sessionId, role: "pm", pending: true, drives: 199 }] });
    for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
      if ((await handle.query<{ state: string }>("state").catch(() => undefined))?.state === "queued") break;
    }
    await handle.signal(SIGNALS.stop, "an operator stopped it");
    expect(await client.workflow.getHandle(workflowIdOf(sessionId)).result()).toBe("an operator stopped it");
    expect(parked).toContain(sessionId);
  }, 150_000);

  it("parks a session whose workflow was cancelled, so it does not start again once Temporal forgets the closed run", async () => {
    const client = new Client({ connection, namespace: namespaceOf("pm") });
    const sessionId = `pm-cancelled-${Date.now()}`;
    const handle = await client.workflow.start("sessionWorkflow", { workflowId: workflowIdOf(sessionId), taskQueue: controlQueueOf("pm"), args: [{ sessionId, role: "pm", pending: false }] });
    for (const until = Date.now() + 60_000; Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
      if ((await handle.query<{ state: string }>("state").catch(() => undefined))?.state === "waiting") break;
    }
    await handle.cancel();
    await expect(handle.result()).rejects.toThrow();
    expect(parked).toContain(sessionId);
  }, 150_000);

  it("learns a work session's repository from the dispatcher's notice when the run was started without one", async () => {
    const client = new Client({ connection, namespace: namespaceOf("pm") });
    const sessionId = `pm-acme-shop-3-${Date.now()}`;
    // repo を持たずに始まった run。前の版の dispatcher が始めた workflow と同じ形。
    const handle = await client.workflow.start("sessionWorkflow", { workflowId: workflowIdOf(sessionId), taskQueue: controlQueueOf("pm"), args: [{ sessionId, role: "pm", pending: false, paused: true }] });
    await handle.signal(SIGNALS.work, { repo: "acme/shop" });
    let repo: unknown;
    for (const until = Date.now() + 60_000; Date.now() < until && repo === undefined; await new Promise((r) => setTimeout(r, 200))) {
      repo = ((await handle.describe()).searchAttributes as Record<string, unknown[]>)[SEARCH_ATTRIBUTES.repo]?.[0];
    }
    expect(repo).toBe("acme/shop");
    await handle.signal(SIGNALS.stop, "the test is over");
  }, 150_000);

  it("parks a session again when it is paused while the resume is still unparking it", async () => {
    const client = new Client({ connection, namespace: namespaceOf("pm") });
    const sessionId = `pm-flip-${Date.now()}`;
    const handle = await client.workflow.start("sessionWorkflow", { workflowId: workflowIdOf(sessionId), taskQueue: controlQueueOf("pm"), args: [{ sessionId, role: "pm", pending: false, paused: true }] });
    for (const until = Date.now() + 60_000; Date.now() < until && !parked.includes(sessionId); ) await new Promise((r) => setTimeout(r, 200));
    let release = () => undefined as void;
    holdUnpark = new Promise<void>((resolve) => (release = resolve));
    await handle.signal(SIGNALS.resume);
    await new Promise((r) => setTimeout(r, 1_500));
    // 外している最中に、また止める。
    await handle.signal(SIGNALS.pause, "again");
    await new Promise((r) => setTimeout(r, 1_000));
    release();
    holdUnpark = undefined;
    for (const until = Date.now() + 30_000; Date.now() < until && parked.filter((id) => id === sessionId).length < 2; ) await new Promise((r) => setTimeout(r, 200));
    // 外したあと、また印を付け、照会も止めていることを返す。
    expect(parked.filter((id) => id === sessionId)).toHaveLength(2);
    expect((await handle.query<{ state: string }>("state")).state).toBe("paused");
    await handle.signal(SIGNALS.stop, "the test is over");
  }, 150_000);

  it("gives up parking a session the role does not own instead of trying again without a pause", async () => {
    const client = new Client({ connection, namespace: namespaceOf("pm") });
    const sessionId = `pm-foreign-${Date.now()}`;
    const handle = await client.workflow.start("sessionWorkflow", { workflowId: workflowIdOf(sessionId), taskQueue: controlQueueOf("pm"), args: [{ sessionId, role: "pm", pending: false, paused: true }] });
    for (const until = Date.now() + 60_000; Date.now() < until && !parkCalls.includes(sessionId); ) await new Promise((r) => setTimeout(r, 200));
    await new Promise((r) => setTimeout(r, 3_000));
    // 何度書いても書けない印は一度であきらめる。前は待ちも無しに書き直し続け、数分で履歴の上限に届いた。
    expect(parkCalls.filter((id) => id === sessionId)).toHaveLength(1);
    expect((await handle.query<{ state: string }>("state")).state).toBe("paused");
    await handle.signal(SIGNALS.stop, "the test is over");
  }, 150_000);
});

