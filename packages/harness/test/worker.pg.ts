import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTask, Harness } from "@earendil-works/pi-durable";
import { createPool, migrate } from "@formica/storage-postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { abortOwnedSessions, readRemote, sendRemote, Worker, type RoleRuntime, type SessionServices } from "../src/index.ts";
import { RemoteSettled } from "../src/signals.ts";
import { readSession } from "../src/loops/costs.ts";
import { fileURLToPath } from "node:url";
import { DirectoryObjectStore } from "@formica/adapters";
import { MemoryObjectStore } from "@formica/core";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { builderRole } from "../src/roles/builder.ts";
import type { RoleDeps } from "../src/roles/common.ts";

const pool = createPool({ connectionString: inject("pgUrl"), max: 30 });
const schema = "formica_worker_test";
beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(() => pool.end());

const faux = fauxProvider({ provider: "faux-worker" });
const models = createModels();
models.setProvider(faux.provider);
const model = { provider: "faux-worker", modelId: faux.getModel().id };

/** planner 役。依頼を root の会話に入れ、モデルの答えを返す。 */
const plannerRole: RoleRuntime = {
  role: "planner",
  async open(session) {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "formica.remote", tasks: [session.replyTask] }));
    const harness = await Harness.open(session.storage, { models, registry, onWake: session.onWake }, context);
    const root = await harness.root(context, { agent: { model } });
    return {
      harness,
      conversationFor: () => Promise.resolve(root.id),
      abort: (_reason, ctx) => root.abort(ctx, { background: true }),
    };
  },
};

let services: SessionServices | undefined;
/** PM 役の task。planner に依頼を送り、返事の signal で起きて答えを結果にする。 */
const askTask = (svc: () => SessionServices) =>
  defineTask<{ question: string; plannerSession: string }, { phase: "ask" } | { phase: "done" }, string>({
    name: "test.ask-planner",
    version: 1,
    initial: () => ({ phase: "ask" }),
    phases: {
      ask: async (task, runtime, ctx) => {
        await sendRemote(svc(), task.id, {
          role: "planner",
          sessionId: task.input.plannerSession,
          requestId: `ask:${task.id}`,
          content: task.input.question,
          key: "plan",
        });
        await runtime.commit(() => ({ status: "sleeping", signals: [RemoteSettled.key("plan")], checkpoint: { phase: "done" } }), ctx);
      },
      done: async (_task, runtime, ctx) => {
        const reply = await readRemote(runtime, "plan", ctx);
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: reply?.answer ?? "none" } }),
          ctx,
        );
      },
    },
    abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
  });

const pmRole: RoleRuntime = {
  role: "pm",
  async open(session) {
    services = session.services;
    const registry = createRegistry();
    registry.install(defineExtension({ name: "test.pm", tasks: [askTask(() => session.services)] }));
    const harness = await Harness.open(session.storage, { models, registry, onWake: session.onWake }, context);
    const root = await harness.root(context, { agent: { model } });
    return { harness, conversationFor: () => Promise.resolve(root.id), abort: (_r, ctx) => root.abort(ctx, { background: true }) };
  },
};

const directory = (worker: Worker) => worker.directory;

async function until(check: () => Promise<boolean>, workers: Worker[], rounds = 200): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    for (const worker of workers) await worker.tick(context);
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("condition was not reached");
}

describe("Worker", () => {
  it("passes a request to another role's session and wakes the asking task with the answer", async () => {
    const pmSession = `pm-${randomUUID()}`;
    const plannerSession = `planner-${randomUUID()}`;
    const pm = new Worker({ pool, schema, role: pmRole, holder: "pm-pod", idleGraceMs: 60_000 });
    const planner = new Worker({ pool, schema, role: plannerRole, holder: "planner-pod", idleGraceMs: 0 });
    const directory = pm.directory;
    await directory.create({ sessionId: pmSession, role: "pm" });
    await pm.tick(context);
    const harness = pm.harness(pmSession)!;
    const task = askTask(() => services!);
    faux.setResponses([fauxAssistantMessage("1. read the spec 2. write the code")]);
    const root = await harness.root(context);
    const taskId = await harness.commit(
      (tx) => tx.createTask(task, { question: "plan the search feature", plannerSession }, {
        ownership: { kind: "conversation" },
        conversationId: root.id,
      }),
      context,
    );

    await until(async () => (await pm.harness(pmSession)?.getTask(taskId, context))?.state.status === "terminal", [pm, planner]);
    const settled = await pm.harness(pmSession)!.waitForTask(taskId, context);
    expect(settled.state.outcome).toEqual({ status: "completed", result: "1. read the spec 2. write the code" });
    // planner の session は持ち主の task と結びついていて、仕事が終われば閉じて lease を手放す。
    expect(await directory.ownedBy({ sessionId: pmSession, taskId })).toEqual([
      { sessionId: plannerSession, role: "planner", owner: { sessionId: pmSession, taskId }, status: "open" },
    ]);
    await until(() => Promise.resolve(!planner.openSessions.includes(plannerSession)), [planner]);
    await pm.stop();
    await planner.stop();
  });

  it("stops every session a task owns when the task is stopped", async () => {
    const pmSession = `pm-${randomUUID()}`;
    const owned = [`planner-${randomUUID()}`, `planner-${randomUUID()}`];
    const planner = new Worker({ pool, schema, role: plannerRole, holder: "planner-pod", idleGraceMs: 60_000 });
    const svc: SessionServices = { sessionId: pmSession, directory: planner.directory };
    await planner.directory.create({ sessionId: pmSession, role: "pm" });
    for (const sessionId of owned) {
      await sendRemote(svc, 7, { role: "planner", sessionId, requestId: `ask:${sessionId}`, content: "plan it", key: sessionId });
    }
    faux.setResponses([fauxAssistantMessage("a"), fauxAssistantMessage("b")]);
    await until(() => Promise.resolve(owned.every((id) => planner.openSessions.includes(id))), [planner]);
    await abortOwnedSessions(svc, 7, "the task was stopped");
    // 止める知らせは mailbox で届き、受けた worker が会話を止めて session を閉じ、lease を手放す。
    await until(async () => (await Promise.all(owned.map((id) => planner.directory.get(id)))).every((info) => info?.status === "closed"), [planner]);
    await until(() => Promise.resolve(owned.every((id) => !planner.openSessions.includes(id))), [planner]);
    await planner.stop();
  });

  it("keeps running after the database fails for a while, and picks up the work once it is back", async () => {
    const plannerSession = `planner-${randomUUID()}`;
    const logs: string[] = [];
    const planner = new Worker({ pool, schema, role: plannerRole, holder: "flaky-pod", idleGraceMs: 60_000, pollMs: 20, log: (m) => logs.push(m) });
    const directory = planner.directory;
    const real = directory.claimable.bind(directory);
    let failures = 2;
    directory.claimable = (...args: Parameters<typeof real>) => (failures-- > 0 ? Promise.reject(new Error("the database failed over")) : real(...args));
    await directory.create({ sessionId: plannerSession, role: "planner" });
    const stop = new AbortController();
    const running = planner.run(stop.signal);
    for (let i = 0; i < 300 && !planner.openSessions.includes(plannerSession); i++) await new Promise((r) => setTimeout(r, 20));
    expect(planner.openSessions).toContain(plannerSession);
    expect(logs).toContain("claiming sessions failed");
    stop.abort();
    await running;
  });

  it("releases the builder's sandbox when the task that owns the builder is stopped", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const provider = new LocalDaemonProvider();
    const router = new SandboxRouter({ provider, pool: "node", idleMs: 60_000 });
    const none = { put: () => Promise.resolve(), get: () => Promise.resolve(undefined), record: () => Promise.resolve(), since: () => Promise.resolve([]), expect: () => Promise.resolve(), find: () => Promise.resolve(undefined) };
    const deps: RoleDeps = {
      models,
      model,
      rules: () => exampleRules,
      policy: () => policy,
      objects: new MemoryObjectStore(),
      fixed: new DirectoryObjectStore(fileURLToPath(new URL("../../../fixed-layer/examples/", import.meta.url))),
      router,
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) } as never,
      memory: { retain: () => Promise.resolve(), recall: () => Promise.resolve([]) },
      events: none,
    };
    const pmSession = `pm-${randomUUID()}`;
    const builderSession = `builder-${randomUUID()}`;
    const builders = new Worker({ pool, schema, role: builderRole(deps), holder: "builder-pod", idleGraceMs: 60_000 });
    const svc: SessionServices = { sessionId: pmSession, directory: builders.directory };
    await builders.directory.create({ sessionId: pmSession, role: "pm" });
    faux.setResponses(Array.from({ length: 20 }, () => fauxAssistantMessage("working on it")));
    await sendRemote(svc, 9, { role: "builder", sessionId: builderSession, requestId: `build:${builderSession}`, content: "build it", key: builderSession });
    await until(() => Promise.resolve(builders.openSessions.includes(builderSession)), [builders]);
    // builder が重い sandbox を使っている状態にする。
    await router.heavy(builderSession);
    expect(provider.held).toContain(builderSession);
    await abortOwnedSessions(svc, 9, "the task was stopped");
    await until(async () => (await builders.directory.get(builderSession))?.status === "closed", [builders]);
    // 止められた task の builder の sandbox は、眠らせるのではなく消す。
    expect(provider.held).not.toContain(builderSession);
    await builders.stop();
    await router.close(context);
  });

  it("finishes a task that was waiting in the middle on another pod after the first pod died", async () => {
    const pmSession = `pm-${randomUUID()}`;
    const plannerSession = `planner-${randomUUID()}`;
    const dying = new Worker({ pool, schema, role: pmRole, holder: "dying-pm", leaseTtlMs: 300, idleGraceMs: 60_000 });
    await dying.directory.create({ sessionId: pmSession, role: "pm" });
    await dying.tick(context);
    const harness = dying.harness(pmSession)!;
    const root = await harness.root(context);
    const taskId = await harness.commit(
      (tx) => tx.createTask(askTask(() => services!), { question: "plan the cart", plannerSession }, { ownership: { kind: "conversation" }, conversationId: root.id }),
      context,
    );
    // task は planner に依頼を送り、返事を待って眠ったところで、Pod が止まらずに消える。
    await until(async () => (await directory(dying).ownedBy({ sessionId: pmSession, taskId })).length === 1, [dying]);
    const next = new Worker({ pool, schema, role: pmRole, holder: "next-pm", idleGraceMs: 60_000 });
    const planner = new Worker({ pool, schema, role: plannerRole, holder: "planner-pod", idleGraceMs: 0 });
    faux.setResponses([fauxAssistantMessage("1. add the cart")]);
    await new Promise((resolve) => setTimeout(resolve, 400));
    // 返事は lease を引き継いだ Pod の task に届き、続きの phase から終わる。
    await until(async () => (await next.harness(pmSession)?.getTask(taskId, context))?.state.status === "terminal", [next, planner]);
    expect((await next.harness(pmSession)!.waitForTask(taskId, context)).state.outcome).toEqual({ status: "completed", result: "1. add the cart" });
    await next.stop();
    await planner.stop();
  });

  it("stops a session even when a broken message sits in front of the stop", async () => {
    const sessionId = `planner-${randomUUID()}`;
    const planner = new Worker({ pool, schema, role: plannerRole, holder: "planner-pod", idleGraceMs: 60_000 });
    await planner.directory.create({ sessionId, role: "planner" });
    await planner.directory.send(`poison-${sessionId}`, sessionId, { kind: "signal", taskId: 1, signal: "formica.no-such-signal", key: "k", value: null });
    await planner.directory.send(`abort-${sessionId}`, sessionId, { kind: "abort", reason: "the task was stopped" });
    await until(async () => (await planner.directory.get(sessionId))?.status === "closed", [planner]);
    await planner.stop();
  });

  it("lets go of its sessions and opens none while the fixed layer's switch halts the role, whatever the role's code does", async () => {
    const sessionId = `planner-${randomUUID()}`;
    let halted: string | undefined;
    const worker = new Worker({ pool, schema, role: plannerRole, holder: "halt-pod", idleGraceMs: 60_000, halted: () => halted });
    await worker.directory.create({ sessionId, role: "planner" });
    await worker.tick(context);
    expect(worker.openSessions).toContain(sessionId);
    halted = "stopped";
    await worker.tick(context);
    expect(worker.openSessions).toEqual([]);
    // 止めている間は、仕事が届いても開かない。
    await worker.directory.send(`wake-${sessionId}`, sessionId, { kind: "signal", taskId: 1, signal: "formica.no-such-signal", key: "k", value: null });
    await worker.tick(context);
    expect(worker.openSessions).toEqual([]);
    halted = undefined;
    await worker.tick(context);
    expect(worker.openSessions).toContain(sessionId);
    await worker.stop();
  });

  it("closes the conversation of a stale drive before a retried drive of the same session opens it again on the same pod", async () => {
    const sessionId = `planner-${randomUUID()}`;
    let opened = 0;
    let forgotten = 0;
    const counting: RoleRuntime = {
      role: "planner",
      async open(session, ctx) {
        opened++;
        const inner = await plannerRole.open(session, ctx);
        return { ...inner, forget: () => (forgotten++, Promise.resolve()) };
      },
    };
    const worker = new Worker({ pool, schema, role: counting, holder: "retry-pod", idleGraceMs: 60_000, pollMs: 20 });
    await worker.directory.create({ sessionId, role: "planner" });
    const first = new AbortController();
    const second = new AbortController();
    const hooks = (signal: AbortSignal) => ({ heartbeat: () => undefined, signal });
    // Temporal が期限を過ぎた drive を同じ Pod で試し直したことにする。前の drive はまだ動いている。
    const stale = worker.drive(sessionId, hooks(first.signal), context);
    for (let i = 0; i < 100 && !worker.openSessions.includes(sessionId); i++) await new Promise((r) => setTimeout(r, 20));
    const retried = worker.drive(sessionId, hooks(second.signal), context);
    await stale;
    for (let i = 0; i < 100 && opened < 2; i++) await new Promise((r) => setTimeout(r, 20));
    // 前の会話は手元だけ閉じ、新しい drive が一つだけ開いている。
    expect(opened).toBe(2);
    expect(forgotten).toBe(1);
    expect(worker.openSessions.filter((id) => id === sessionId)).toHaveLength(1);
    second.abort();
    await retried.catch(() => undefined);
    first.abort();
    await worker.stop();
  });

  it("hands a session straight back when it is given to a worker that is stopping, without opening it", async () => {
    const sessionId = `planner-${randomUUID()}`;
    let opened = 0;
    const counting: RoleRuntime = {
      role: "planner",
      async open(session, ctx) {
        opened++;
        return plannerRole.open(session, ctx);
      },
    };
    const worker = new Worker({ pool, schema, role: counting, holder: "stopping-pod", idleGraceMs: 60_000, pollMs: 20 });
    await worker.directory.create({ sessionId, role: "planner" });
    await worker.stop();
    await expect(worker.drive(sessionId, { heartbeat: () => undefined, signal: new AbortController().signal }, context)).rejects.toThrow(/the worker is stopping/);
    expect(opened).toBe(0);
  });

  it("lets anyone read a session another pod is running, without taking its lease or writing to it", async () => {
    const sessionId = `planner-${randomUUID()}`;
    const worker = new Worker({ pool, schema, role: plannerRole, holder: "busy-pod", idleGraceMs: 60_000 });
    await worker.directory.create({ sessionId, role: "planner" });
    await worker.tick(context);
    expect(worker.openSessions).toContain(sessionId);
    // 同じ会話を何人もが見られる。読む側は lease を取らないので、動いている Pod の邪魔をしない。lease の無い storage が書き込みを
    // 拒むことは lease.pg.ts が確かめている。
    const read = await readSession(pool, schema, sessionId, async (harness) => (await harness.root(context)).id);
    expect(read).toBeDefined();
    const other = new Worker({ pool, schema, role: plannerRole, holder: "other-pod", idleGraceMs: 60_000 });
    await other.tick(context);
    expect(other.openSessions).not.toContain(sessionId);
    await other.stop();
    await worker.stop();
  });

  it("keeps renewing the leases of open sessions while claiming new ones fails", async () => {
    const sessionId = `planner-${randomUUID()}`;
    const first = new Worker({ pool, schema, role: plannerRole, holder: "busy-pod", leaseTtlMs: 300, idleGraceMs: 60_000 });
    await first.directory.create({ sessionId, role: "planner" });
    await first.tick(context);
    expect(first.openSessions).toContain(sessionId);
    first.directory.claimable = () => Promise.reject(new Error("the pool is exhausted"));
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await first.tick(context);
    }
    const second = new Worker({ pool, schema, role: plannerRole, holder: "next-pod", idleGraceMs: 60_000 });
    await second.tick(context);
    expect(second.openSessions).not.toContain(sessionId);
    expect(first.openSessions).toContain(sessionId);
    await second.stop();
    await first.stop();
  });

  it("keeps renewing the leases of open sessions while checking whether they were released waits on GitHub", async () => {
    const sessionId = `planner-${randomUUID()}`;
    // GitHub の rate limit の待ちのように、確かめがいつまでも返らない。
    const first = new Worker({ pool, schema, role: plannerRole, holder: "waiting-pod", leaseTtlMs: 300, idleGraceMs: 60_000, released: () => new Promise<undefined>(() => {}) });
    await first.directory.create({ sessionId, role: "planner" });
    await first.tick(context);
    expect(first.openSessions).toContain(sessionId);
    for (let i = 0; i < 6; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      await Promise.race([first.tick(context), new Promise((_, reject) => setTimeout(() => reject(new Error("the tick waited on the release check")), 1_000))]);
    }
    const second = new Worker({ pool, schema, role: plannerRole, holder: "other-pod", idleGraceMs: 60_000 });
    await second.tick(context);
    expect(second.openSessions).not.toContain(sessionId);
    await second.stop();
    await first.stop();
  });

  it("lets another pod resume a session whose pod died without releasing its lease", async () => {
    const sessionId = `planner-${randomUUID()}`;
    // close は sandbox のような外の資源を消す。lease を失った Pod がそれを呼ぶと、引き継いだ Pod の資源を消してしまう。
    const closed: string[] = [];
    const watched: RoleRuntime = {
      role: "planner",
      async open(session, ctx) {
        const opened = await plannerRole.open(session, ctx);
        return { ...opened, close: () => (closed.push(session.sessionId), Promise.resolve()) };
      },
    };
    const first = new Worker({ pool, schema, role: watched, holder: "dying-pod", leaseTtlMs: 300, idleGraceMs: 60_000 });
    await first.directory.create({ sessionId, role: "planner" });
    await first.tick(context);
    expect(first.openSessions).toContain(sessionId);
    // first は止まらずに消えた。lease の更新が止まるので、期限のあとで second が拾う。
    const second = new Worker({ pool, schema, role: plannerRole, holder: "next-pod", idleGraceMs: 60_000 });
    await second.tick(context);
    expect(second.openSessions).not.toContain(sessionId);
    await new Promise((resolve) => setTimeout(resolve, 400));
    await second.tick(context);
    expect(second.openSessions).toContain(sessionId);
    // 古い Pod は lease の更新を拒まれ、書く前にその session を手放す。書き込みそのものも fencing token で拒まれる。
    faux.setResponses([fauxAssistantMessage("late")]);
    await first.directory.send(`m-${sessionId}`, sessionId, { kind: "submit", requestId: "late", content: "hi" });
    await first.tick(context);
    expect(first.openSessions).not.toContain(sessionId);
    expect(closed).toEqual([]);
    await second.stop();
    await first.stop();
  });

  it("does not clean up a session on stop once another pod holds its lease", async () => {
    const sessionId = `planner-${randomUUID()}`;
    const closed: string[] = [];
    const watched: RoleRuntime = {
      role: "planner",
      async open(session, ctx) {
        const opened = await plannerRole.open(session, ctx);
        return { ...opened, close: () => (closed.push(session.sessionId), Promise.resolve()) };
      },
    };
    const first = new Worker({ pool, schema, role: watched, holder: "slow-pod", leaseTtlMs: 300, idleGraceMs: 60_000 });
    await first.directory.create({ sessionId, role: "planner" });
    await first.tick(context);
    expect(first.openSessions).toContain(sessionId);
    // first の巡回が止まっている間に lease が切れ、second が session を開いて眠りの時刻を決めた。
    await new Promise((resolve) => setTimeout(resolve, 400));
    const second = new Worker({ pool, schema, role: plannerRole, holder: "next-pod", idleGraceMs: 60_000 });
    await second.tick(context);
    expect(second.openSessions).toContain(sessionId);
    await second.directory.setWake(sessionId, { active: false, at: Date.UTC(2030, 0, 1) });
    // SIGTERM で first が止まっても、もう持ち主ではないので、sandbox の後片付けも眠りの上書きもしない。
    await first.stop();
    expect(closed).toEqual([]);
    const row = await pool.query<{ wake_at: Date | null }>(`SELECT wake_at FROM ${schema}.sessions WHERE session_id = $1`, [sessionId]);
    expect(row.rows[0]?.wake_at?.getTime()).toBe(Date.UTC(2030, 0, 1));
    await second.stop();
  });
});
