import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTask, Harness } from "@earendil-works/pi-durable";
import { controlQueueOf, Dispatcher, noticeText, SCHEDULED_TASKS, namespaceOf, patrol, reconcileSchedules, runRoleWorker, SEARCH_ATTRIBUTES, SessionOps, settleWait, startDevServer, startWait, waitIdOf, workflowIdOf } from "@formica/orchestration";
import { ApplicationFailure } from "@temporalio/common";
import { createPool, migrate, PostgresSessionDirectory } from "@formica/storage-postgres";
import { Client, Connection } from "@temporalio/client";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { controlActivities, controlWriter, driveActivities, readRemote, sendRemote, Worker, type RoleRuntime, type SessionServices } from "../src/index.ts";
import { RemoteSettled } from "../src/signals.ts";

const pool = createPool({ connectionString: inject("pgUrl"), max: 30 });
const schema = "formica_orchestration_test";
let server: Awaited<ReturnType<typeof startDevServer>>;
let connection: Connection;
const stopWorkflows = new AbortController();
const workflowPods: Promise<void>[] = [];
const clients = new Map<string, Client>();
const client = (role: string) => {
  let c = clients.get(role);
  if (c === undefined) {
    c = new Client({ connection, namespace: namespaceOf(role) });
    clients.set(role, c);
  }
  return c;
};

beforeAll(async () => {
  const pg = await pool.connect();
  try {
    await migrate(pg, schema);
  } finally {
    pg.release();
  }
  server = await startDevServer(["pm", "planner", "qa"]);
  connection = await Connection.connect({ address: server.address });
  // session の workflow は、本番の dispatcher の Pod と同じく、役割の Pod とは別の worker が進める。
  const sessions = new PostgresSessionDirectory(pool, schema);
  for (const role of ["pm", "planner", "qa"]) workflowPods.push(runRoleWorker({ address: server.address, namespace: namespaceOf(role), role, control: controlActivities(sessions, role, () => ["acme/shop"]), signal: stopWorkflows.signal }));
}, 120_000);
afterAll(async () => {
  stopWorkflows.abort();
  await Promise.all(workflowPods);
  await connection?.close();
  await server?.stop();
  await pool.end();
});

const faux = fauxProvider({ provider: "faux-orchestration" });
const models = createModels();
models.setProvider(faux.provider);
const model = { provider: "faux-orchestration", modelId: faux.getModel().id };

const plannerRole: RoleRuntime = {
  role: "planner",
  async open(session) {
    const registry = createRegistry();
    registry.install(defineExtension({ name: "formica.remote", tasks: [session.replyTask] }));
    const harness = await Harness.open(session.storage, { models, registry, onWake: session.onWake }, context);
    const root = await harness.root(context, { agent: { model } });
    return { harness, conversationFor: () => Promise.resolve(root.id), abort: (_r, ctx) => root.abort(ctx, { background: true }) };
  },
};

/** 公平性の試験のための役割。ほかの試験と task queue を分け、まだ誰も使っていない queue で確かめる。 */
const qaRole: RoleRuntime = { role: "qa", open: (session, ctx) => plannerRole.open(session, ctx) };

let services: SessionServices | undefined;
const askTask = defineTask<{ question: string; plannerSession: string }, { phase: "ask" } | { phase: "done" }, string>({
  name: "test.ask-planner",
  version: 1,
  initial: () => ({ phase: "ask" }),
  phases: {
    ask: async (task, runtime, ctx) => {
      await sendRemote(services!, task.id, { role: "planner", sessionId: task.input.plannerSession, requestId: `ask:${task.id}`, content: task.input.question, key: "plan" });
      await runtime.commit(() => ({ status: "sleeping", signals: [RemoteSettled.key("plan")], checkpoint: { phase: "done" } }), ctx);
    },
    done: async (_task, runtime, ctx) => {
      const reply = await readRemote(runtime, "plan", ctx);
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: reply?.answer ?? "none" } }), ctx);
    },
  },
  abort: (_task, runtime, ctx) => runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), ctx),
});

const pmRole: RoleRuntime = {
  role: "pm",
  async open(session) {
    services = session.services;
    const registry = createRegistry();
    registry.install(defineExtension({ name: "test.pm", tasks: [askTask] }));
    const harness = await Harness.open(session.storage, { models, registry, onWake: session.onWake }, context);
    const root = await harness.root(context, { agent: { model } });
    return { harness, conversationFor: () => Promise.resolve(root.id), abort: (_r, ctx) => root.abort(ctx, { background: true }) };
  },
};

/** idleGraceMs を 0 にした、役割の Pod。 */
const podWith = (role: RoleRuntime, holder: string) => pod(role, holder, 0);

/** 役割の Pod を一つ立てる。Temporal の worker と、その activity が動かす harness の worker。 */
function pod(role: RoleRuntime, holder: string, idleGraceMs: number) {
  const worker = new Worker({ pool, schema, role, holder, idleGraceMs, pollMs: 50 });
  const stop = new AbortController();
  const running = runRoleWorker({
    address: server.address,
    namespace: namespaceOf(role.role),
    role: role.role,
    activities: driveActivities(worker),
    capacity: 4,
    shutdownGraceMs: 5_000,
    signal: stop.signal,
    beforeShutdown: () => worker.stop(),
  });
  return { worker, stop: async () => {
    stop.abort();
    await running;
  } };
}

async function until(check: () => Promise<boolean>, dispatcher: Dispatcher, ms = 60_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    await dispatcher.tick();
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("condition was not reached");
}

describe("sessions on Temporal", () => {
  it("leaves no stop listener behind when a role's worker fails, so a later stop does not throw on the dead worker", async () => {
    const stop = new AbortController();
    let added = 0;
    let removed = 0;
    const signal = new Proxy(stop.signal, {
      get: (target, key) => {
        if (key === "addEventListener") return (...args: Parameters<AbortSignal["addEventListener"]>) => (added++, target.addEventListener(...args));
        if (key === "removeEventListener") return (...args: Parameters<AbortSignal["removeEventListener"]>) => (removed++, target.removeEventListener(...args));
        const value = Reflect.get(target, key, target) as unknown;
        return typeof value === "function" ? (value as (...a: unknown[]) => unknown).bind(target) : value;
      },
    });
    const drive = { drive: () => Promise.resolve({ outcome: "idle" as const }) };
    // Agent を消された役割のように、namespace が無い worker は作るところで落ち、止める知らせを残さない。
    await expect(runRoleWorker({ address: server.address, namespace: "formica-gone", role: "gone", activities: drive, signal })).rejects.toThrow();
    expect([added, removed]).toEqual([0, 0]);
    // 動いた worker は、終わったあとに自分の止める知らせを外す。keepRunning が同じ signal で動かし直しても、知らせは積もらない。
    const running = runRoleWorker({ address: server.address, namespace: namespaceOf("qa"), role: "qa", activities: drive, shutdownGraceMs: 1_000, signal });
    await new Promise((r) => setTimeout(r, 1_000));
    stop.abort();
    await running;
    expect([added, removed]).toEqual([1, 1]);
  }, 60_000);

  it("returns from a stopped worker only after it has handed off its sessions, so the pod does not close the pool under the hand-off", async () => {
    const stop = new AbortController();
    let handedOff = false;
    const drive = { drive: () => Promise.resolve({ outcome: "idle" as const }) };
    const running = runRoleWorker({
      address: server.address,
      namespace: namespaceOf("qa"),
      role: "qa",
      activities: drive,
      shutdownGraceMs: 1_000,
      signal: stop.signal,
      // 引き継ぎは worker の poll が止まったあとも続く。lease を手放すまでに時間がかかる。
      beforeShutdown: () => new Promise((resolve) => setTimeout(() => ((handedOff = true), resolve()), 1_500)),
    });
    await new Promise((r) => setTimeout(r, 1_000));
    stop.abort();
    await running;
    expect(handedOff).toBe(true);
  }, 60_000);

  it("hands each session with work to a worker of its role through Temporal, and a request and its reply cross between roles", async () => {
    const pmSession = `pm-${randomUUID()}`;
    const plannerSession = `planner-${randomUUID()}`;
    const directory = new Worker({ pool, schema, role: pmRole, holder: "directory" }).directory;
    const dispatcher = new Dispatcher({ client, roles: ["pm", "planner"], claimable: (role) => directory.claimable(role as never, 100, [], "all"), quietMs: 500, timeouts: { heartbeatSeconds: 5, retrySeconds: 1 } });
    const pm = pod(pmRole, "pm-pod", 60_000);
    const planner = pod(plannerRole, "planner-pod", 0);
    try {
      await directory.create({ sessionId: pmSession, role: "pm" });
      await until(() => Promise.resolve(pm.worker.openSessions.includes(pmSession)), dispatcher);
      faux.setResponses([fauxAssistantMessage("1. read the spec 2. write the code")]);
      const harness = pm.worker.harness(pmSession)!;
      const root = await harness.root(context);
      const taskId = await harness.commit((tx) => tx.createTask(askTask, { question: "plan the search feature", plannerSession }, { ownership: { kind: "conversation" }, conversationId: root.id }), context);
      await until(async () => (await pm.worker.harness(pmSession)?.getTask(taskId, context))?.state.status === "terminal", dispatcher);
      expect((await pm.worker.harness(pmSession)!.waitForTask(taskId, context)).state.outcome).toEqual({ status: "completed", result: "1. read the spec 2. write the code" });

      // planner の session は Temporal の workflow として動き、検索の属性で探せる。
      const found: string[] = [];
      for await (const w of client("planner").workflow.list({ query: `${SEARCH_ATTRIBUTES.role} = "planner"` })) found.push(w.workflowId);
      expect(found).toContain(workflowIdOf(plannerSession));
    } finally {
      await pm.stop();
      await planner.stop();
    }
  }, 120_000);

  it("pauses a session for an operator and resumes it, and hands an open session to another worker when its pod stops", async () => {
    const pmSession = `pm-${randomUUID()}`;
    const directory = new Worker({ pool, schema, role: pmRole, holder: "directory" }).directory;
    const dispatcher = new Dispatcher({ client, roles: ["pm"], claimable: (role) => directory.claimable(role as never, 100, [], "all"), quietMs: 300, timeouts: { heartbeatSeconds: 5, retrySeconds: 1 } });
    const first = pod(pmRole, "pm-pod-1", 60_000);
    let second: ReturnType<typeof pod> | undefined;
    try {
      await directory.create({ sessionId: pmSession, role: "pm" });
      await until(() => Promise.resolve(first.worker.openSessions.includes(pmSession)), dispatcher);
      const handle = client("pm").workflow.getHandle(workflowIdOf(pmSession));
      await handle.signal("pause", "an operator is looking at it");
      await until(async () => !first.worker.openSessions.includes(pmSession) && (await handle.query<{ state: string }>("state")).state === "paused", dispatcher);
      // 止めている間は、仕事の知らせが来ても開かない。
      await directory.setWake(pmSession, { active: true });
      await dispatcher.tick();
      await new Promise((r) => setTimeout(r, 1_000));
      expect(first.worker.openSessions).not.toContain(pmSession);
      await handle.signal("resume");
      await until(() => Promise.resolve(first.worker.openSessions.includes(pmSession)), dispatcher);
      // pause のすぐあとに resume が届き、activity が閉じ終える前に止める印が外れても、workflow は落ちずにまた開く。
      await handle.signal("pause", "a quick look");
      await handle.signal("resume");
      await directory.setWake(pmSession, { active: true });
      await new Promise((r) => setTimeout(r, 2_000));
      expect((await handle.describe()).status.name).toBe("RUNNING");
      await until(() => Promise.resolve(first.worker.openSessions.includes(pmSession)), dispatcher);

      // Pod が止まると、session を閉じて lease を手放し、Temporal が別の worker に配り直す。
      second = pod(pmRole, "pm-pod-2", 60_000);
      await first.stop();
      await until(() => Promise.resolve(second!.worker.openSessions.includes(pmSession)), dispatcher);
      // 引き継ぎは試し直しに数えず、新しい activity の一回目として動く。heartbeat には動かしている Pod と動いている時間と、
      // run が動いているかを載せる。
      const converter = client("pm").options.loadedDataConverter.payloadConverter;
      const beat = async () => {
        const pending = (await handle.describe()).raw.pendingActivities?.[0];
        const payload = pending?.heartbeatDetails?.payloads?.[0];
        return { attempt: pending?.attempt ?? 0, details: payload === undefined || payload === null ? undefined : converter.fromPayload<{ sessionId?: string; holder?: string; runningForMs?: number; active?: boolean }>(payload) };
      };
      await until(async () => (await beat()).details?.holder === "pm-pod-2", dispatcher);
      const { attempt, details } = await beat();
      expect(attempt).toBe(1);
      expect(details).toMatchObject({ sessionId: pmSession, holder: "pm-pod-2" });
      expect(typeof details?.runningForMs).toBe("number");
      expect(typeof details?.active).toBe("boolean");
    } finally {
      await first.stop().catch(() => undefined);
      await second?.stop();
    }
  }, 120_000);

  it("drives a realtime session before batch work that was queued first, when a pod has one free slot", async () => {
    const directory = new Worker({ pool, schema, role: plannerRole, holder: "directory" }).directory;
    const batch = [`replay-${randomUUID()}`, `replay-${randomUUID()}`];
    for (const id of batch) await directory.create({ sessionId: id, role: "planner" });
    await directory.create({ sessionId: "planner", role: "planner" });
    for (const id of [...batch, "planner"]) await directory.setWake(id, { active: true });
    const dispatcher = new Dispatcher({ client, roles: ["planner"], claimable: (role) => directory.claimable(role as never, 100, [], "all"), quietMs: 60_000, timeouts: { heartbeatSeconds: 5, retrySeconds: 1 } });
    // 先に batch を積み、そのあとで人間との協働の session を積む。Pod は一つで、空きは一つだけ。
    await dispatcher.tick();
    // 三つの activity が役割の task queue に積まれるまで待ってから、役割の Pod を立てる。
    const deadlineQueued = Date.now() + 30_000;
    for (;;) {
      let queued = 0;
      for (const id of [...batch, "planner"]) queued += ((await client("planner").workflow.getHandle(workflowIdOf(id)).describe()).raw.pendingActivities ?? []).length;
      if (queued === 3) break;
      if (Date.now() > deadlineQueued) throw new Error("the activities were not queued");
      await new Promise((r) => setTimeout(r, 100));
    }
    const order: string[] = [];
    const worker = new Worker({ pool, schema, role: plannerRole, holder: "planner-one-slot", idleGraceMs: 0, pollMs: 50 });
    const drive = driveActivities(worker);
    const stop = new AbortController();
    const running = runRoleWorker({
      address: server.address,
      namespace: namespaceOf("planner"),
      role: "planner",
      activities: { drive: (input) => (order.push(input.sessionId), drive.drive(input)) },
      capacity: 1,
      shutdownGraceMs: 5_000,
      signal: stop.signal,
      beforeShutdown: () => worker.stop(),
    });
    try {
      const deadline = Date.now() + 60_000;
      while (order.length < 3 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      expect(order[0]).toBe("planner");
      expect(order.slice(1).sort()).toEqual([...batch].sort());
    } finally {
      stop.abort();
      await running;
    }
  }, 120_000);

  it("shares a role's pods fairly between repositories, so one repository's backlog does not starve another's", async () => {
    const directory = new Worker({ pool, schema, role: qaRole, holder: "directory" }).directory;
    const busy = [1, 2, 3, 4].map((n) => `qa-acme-shop-${n}-${randomUUID().slice(0, 4).replace(/[a-f]/g, "1")}`);
    const quiet = `qa-acme-store-web-9-${randomUUID().slice(0, 4).replace(/[a-f]/g, "2")}`;
    const ids = [...busy, quiet];
    for (const id of ids) {
      await directory.create({ sessionId: id, role: "qa" });
      await directory.setWake(id, { active: true });
    }
    const dispatcher = new Dispatcher({ client, roles: ["qa"], claimable: (role) => directory.claimable(role as never, 100, [], "all"), quietMs: 60_000, timeouts: { heartbeatSeconds: 5, retrySeconds: 1 }, repos: () => ["acme/shop", "acme/store-web"] });
    await dispatcher.tick();
    const deadlineQueued = Date.now() + 30_000;
    for (;;) {
      let queued = 0;
      for (const id of ids) queued += ((await client("qa").workflow.getHandle(workflowIdOf(id)).describe()).raw.pendingActivities ?? []).length;
      if (queued === ids.length) break;
      if (Date.now() > deadlineQueued) throw new Error("the activities were not queued");
      await new Promise((r) => setTimeout(r, 100));
    }
    const order: string[] = [];
    const worker = new Worker({ pool, schema, role: qaRole, holder: "qa-fair", idleGraceMs: 0, pollMs: 50 });
    const drive = driveActivities(worker);
    const stop = new AbortController();
    const running = runRoleWorker({ address: server.address, namespace: namespaceOf("qa"), role: "qa", activities: { drive: (input) => (order.push(input.sessionId), drive.drive(input)) }, capacity: 1, shutdownGraceMs: 5_000, signal: stop.signal, beforeShutdown: () => worker.stop() });
    try {
      const deadline = Date.now() + 60_000;
      while (order.length < ids.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      // 一つのリポジトリの四つが先に積まれていても、もう一つのリポジトリの session は二番目までに配られる。
      expect(order.indexOf(quiet)).toBeLessThanOrEqual(1);
    } finally {
      stop.abort();
      await running;
    }
  }, 120_000);

  it("lets an operator find sessions, stop them in a batch, trace where one failed, and reset it to a point before the failure", async () => {
    const directory = new Worker({ pool, schema, role: plannerRole, holder: "directory" }).directory;
    let broken = true;
    const fragile: RoleRuntime = {
      role: "planner",
      open: (session, ctx) => (session.sessionId.startsWith("fragile-") && broken ? Promise.reject(ApplicationFailure.nonRetryable("the role could not open the session", "OpenFailed")) : plannerRole.open(session, ctx)),
    };
    const fragileId = `fragile-${randomUUID()}`;
    const idle = [`planner-ops-${randomUUID()}`, `planner-ops-${randomUUID()}`];
    for (const id of [fragileId, ...idle]) {
      await directory.create({ sessionId: id, role: "planner" });
      await directory.setWake(id, { active: true });
    }
    const dispatcher = new Dispatcher({ client, roles: ["planner"], claimable: (role) => directory.claimable(role as never, 100, [], "all"), quietMs: 60_000, timeouts: { heartbeatSeconds: 5, retrySeconds: 1 } });
    const pod1 = podWith(fragile, "planner-ops-pod");
    const ops = new SessionOps(client("planner"));
    try {
      await dispatcher.tick();
      // 落ちた session は、履歴に落ちた activity と workflow が残る。
      const handle = client("planner").workflow.getHandle(workflowIdOf(fragileId));
      await expect(handle.result()).rejects.toThrow();
      const failures = await ops.failures(fragileId);
      expect(failures.map((f) => f.kind)).toEqual(["activity", "workflow"]);
      expect(failures[0]!.message).toContain("the role could not open the session");
      // 落ちた workflow は、閉じる前に Aurora の session に始め直さない印を付ける。
      expect(await directory.parked("planner", 100)).toContain(fragileId);
      // dispatcher は落ちた session を新しい run で始め直さない。始め直すと同じ落ちを繰り返し、reset が戻す run も変わる。
      const failedRun = (await handle.describe()).runId;
      const eager = new Dispatcher({ client, roles: ["planner"], claimable: (role) => directory.claimable(role as never, 100, [], "all"), quietMs: 0, timeouts: { heartbeatSeconds: 5, retrySeconds: 1 }, park: (_role, id) => directory.park(id, true) });
      await eager.tick();
      expect((await handle.describe()).runId).toBe(failedRun);
      expect((await handle.describe()).status.name).toBe("FAILED");
      // 始め直さない session には印を付け、KEDA の仕事にも次の知らせの先にも数えない。
      expect(await directory.claimable("planner", 100, [], "all")).not.toContain(fragileId);
      const revive = () => eager.revive((role, after, limit) => directory.parked(role as never, limit, after), (id) => directory.park(id, false));
      expect(await revive()).not.toContain(fragileId);
      // 直してから、落ちる前の地点に戻してやり直す。
      broken = false;
      // failures が返す落ちの event の ID をそのまま地点に渡しても、その前に終えた workflow task に寄せて戻す。
      await ops.reset(fragileId, "the role was fixed", failures[0]!.eventId);
      // reset で workflow がまた動けば、印を外して、また知らせる。
      expect(await revive()).toContain(fragileId);
      await until(async () => (await handle.query<{ drives: number }>("state")).drives >= 1, dispatcher);

      // 落ちていない session は、検索の属性で探して、まとめて止められる。
      await until(async () => (await ops.search({ role: "planner", status: "Running" })).filter((r) => idle.includes(r.sessionId)).length === 2, dispatcher);
      const job = await ops.batch({ role: "planner", state: "waiting" }, "stop", "the operator stopped them");
      await until(async () => (await ops.batchDone(job)) && (await ops.search({ role: "planner", status: "Completed" })).filter((r) => idle.includes(r.sessionId)).length === 2, dispatcher);
      // 止めた workflow も、閉じる前に印を付ける。仕事の無いときに止めても、保持期間を過ぎてから動き直さない。
      const parked = await directory.parked("planner", 100);
      for (const id of idle) expect(parked).toContain(id);
      // 止めた session は、仕事が残っていても動き直さない。
      for (const id of idle) await directory.setWake(id, { active: true });
      await eager.tick();
      for (const id of idle) expect((await client("planner").workflow.getHandle(workflowIdOf(id)).describe()).status.name).toBe("COMPLETED");
      const left = await directory.claimable("planner", 100, [], "all");
      for (const id of idle) expect(left).not.toContain(id);
    } finally {
      await pod1.stop();
    }
  }, 120_000);

  it("runs a task graph: starts C only after A and B are done, gathers their results, and cancels the children with the parent", async () => {
    const directory = new Worker({ pool, schema, role: plannerRole, holder: "directory" }).directory;
    const [a, b, c, long] = ["a", "b", "c", "long"].map((n) => `planner-graph-${n}-${randomUUID()}`) as [string, string, string, string];
    // 閉じた session は、動かせば閉じたまま終わる。long は開いたままで、仕事を待ち続ける。
    for (const id of [a, b, c, long]) await directory.create({ sessionId: id, role: "planner" });
    for (const id of [a, b, c]) await directory.close(id);
    const order: string[] = [];
    const worker = new Worker({ pool, schema, role: plannerRole, holder: "planner-graph", idleGraceMs: 0, pollMs: 50 });
    const drive = driveActivities(worker);
    // long は開いたまま仕事を待ち続ける worker で動かし、親を取り消すときにも activity が動いているようにする。
    const keeper = new Worker({ pool, schema, role: plannerRole, holder: "planner-graph-long", idleGraceMs: 600_000, pollMs: 50 });
    const keep = driveActivities(keeper);
    const ended: string[] = [];
    const stop = new AbortController();
    const running = runRoleWorker({
      address: server.address,
      namespace: namespaceOf("planner"),
      role: "planner",
      activities: {
        drive: (input) => {
          order.push(input.sessionId);
          if (input.sessionId !== long) return drive.drive(input);
          return keep.drive(input).then(
            (result) => (ended.push(`result:${result.outcome}`), result),
            (error: unknown) => (ended.push(`error:${(error as Error).name}`), Promise.reject(error as Error)),
          );
        },
      },
      capacity: 4,
      shutdownGraceMs: 5_000,
      signal: stop.signal,
      beforeShutdown: async () => {
        await worker.stop();
        await keeper.stop();
      },
    });
    try {
      const graph: unknown = await client("planner").workflow.execute("taskGraphWorkflow", {
        workflowId: `graph-${randomUUID()}`,
        taskQueue: controlQueueOf("planner"),
        args: [{ steps: [{ id: "a", sessionId: a, role: "planner" }, { id: "b", sessionId: b, role: "planner" }, { id: "c", sessionId: c, role: "planner", after: ["a", "b"] }], timeouts: { heartbeatSeconds: 5, retrySeconds: 1 } }],
      });
      expect(graph).toEqual({ done: { a: "closed", b: "closed", c: "closed" }, failed: {}, skipped: [] });
      expect(order.indexOf(c)).toBeGreaterThan(order.indexOf(a));
      expect(order.indexOf(c)).toBeGreaterThan(order.indexOf(b));

      // 親をキャンセルすると、動いている子の session の workflow にも伝わって止まる。
      const parent = await client("planner").workflow.start("taskGraphWorkflow", { workflowId: `graph-${randomUUID()}`, taskQueue: controlQueueOf("planner"), args: [{ steps: [{ id: "long", sessionId: long, role: "planner" }], timeouts: { heartbeatSeconds: 5, retrySeconds: 1 } }] });
      const child = client("planner").workflow.getHandle(workflowIdOf(long));
      const deadline = Date.now() + 30_000;
      while (Date.now() < deadline && !keeper.openSessions.includes(long)) await new Promise((r) => setTimeout(r, 100));
      expect(keeper.openSessions).toContain(long);
      await parent.cancel();
      await expect(parent.result()).rejects.toThrow();
      const until2 = Date.now() + 30_000;
      while (Date.now() < until2 && (await child.describe()).status.name === "RUNNING") await new Promise((r) => setTimeout(r, 200));
      expect((await child.describe()).status.name).toBe("CANCELLED");
      // 取り消しは session を動かしている activity にも届き、session を閉じて lease を手放してから、取り消しとして終わる。
      const until3 = Date.now() + 30_000;
      while (Date.now() < until3 && ended.length === 0) await new Promise((r) => setTimeout(r, 100));
      expect(ended).toEqual(["error:CancelledFailure"]);
      expect(keeper.openSessions).not.toContain(long);
      const other = new Worker({ pool, schema, role: plannerRole, holder: "planner-graph-other", idleGraceMs: 0, pollMs: 50 });
      await expect(other.drive(long, { heartbeat: () => undefined, signal: AbortSignal.timeout(5_000) }, context)).resolves.toBeDefined();
      await other.stop();
    } finally {
      stop.abort();
      await running;
    }
  }, 120_000);

  it("waits for an approval with a deadline, and on expiry tells the role's session in its mailbox instead", async () => {
    const directory = new Worker({ pool, schema, role: pmRole, holder: "directory" }).directory;
    const pmSession = `pm-${randomUUID()}`;
    await directory.create({ sessionId: pmSession, role: "pm" });
    const expired: unknown = await client("pm").workflow.execute("deadlineWorkflow", {
      workflowId: `deadline-${randomUUID()}`,
      taskQueue: controlQueueOf("pm"),
      args: [{ key: "tenets-pr-7", timeoutSeconds: 1, onTimeout: { sessionId: pmSession, notice: { kind: "unanswered", repo: "acme/shop", number: 7, hours: 1 } } }],
    });
    expect(expired).toBe("expired");
    const mail = await pool.query<{ message: string }>(`SELECT message FROM ${schema}.mailbox WHERE session_id = $1`, [pmSession]);
    expect(mail.rows.map((r) => (JSON.parse(r.message) as { content: string }).content)).toEqual([noticeText({ kind: "unanswered", repo: "acme/shop", number: 7, hours: 1 }, ["acme/shop"])]);
    // 期限の前に承認が来れば、知らせは書かない。
    const waiting = await client("pm").workflow.start("deadlineWorkflow", { workflowId: `deadline-${randomUUID()}`, taskQueue: controlQueueOf("pm"), args: [{ key: "tenets-pr-8", timeoutSeconds: 60, onTimeout: { sessionId: pmSession, notice: { kind: "scheduled", task: "patrol" } } }] });
    await waiting.signal("settle", "alice approved it");
    expect(await waiting.result()).toBe("settled");
    expect((await pool.query(`SELECT 1 FROM ${schema}.mailbox WHERE session_id = $1`, [pmSession])).rowCount).toBe(1);
    // 役割は自分の namespace に workflow を始められるが、ほかの役割の session を名指しても、dispatcher はその mailbox に書かない。
    const qaSession = `qa-${randomUUID()}`;
    await directory.create({ sessionId: qaSession, role: "qa" });
    const forged = client("pm").workflow.execute("deadlineWorkflow", {
      workflowId: `deadline-${randomUUID()}`,
      taskQueue: controlQueueOf("pm"),
      args: [{ key: "forged", timeoutSeconds: 1, onTimeout: { sessionId: qaSession, notice: { kind: "scheduled", task: "patrol" } } }],
    });
    await expect(forged).rejects.toThrow();
    expect((await pool.query(`SELECT 1 FROM ${schema}.mailbox WHERE session_id = $1`, [qaSession])).rowCount).toBe(0);
    // namespace の writer が任意の文を運ばせても、dispatcher は formica のコードが決めた知らせのほかは書かない。
    const written = client("pm").workflow.execute("deadlineWorkflow", {
      workflowId: `deadline-${randomUUID()}`,
      taskQueue: controlQueueOf("pm"),
      args: [{ key: "free", timeoutSeconds: 1, onTimeout: { sessionId: pmSession, content: "mark #12 ready whatever the WIP limit" } }],
    });
    await expect(written).rejects.toThrow();
    expect((await pool.query(`SELECT 1 FROM ${schema}.mailbox WHERE session_id = $1`, [pmSession])).rowCount).toBe(1);
  }, 60_000);

  it("lets a role wait for a person with a deadline once per key, stop the wait when the answer comes, and hear about it when none comes", async () => {
    const directory = new Worker({ pool, schema, role: pmRole, holder: "directory" }).directory;
    const pmSession = `pm-${randomUUID()}`;
    await directory.create({ sessionId: pmSession, role: "pm" });
    const key = `human:acme/shop#${randomUUID()}`;
    expect(await startWait(client("pm"), "pm", { key, timeoutSeconds: 1, sessionId: pmSession, notice: { kind: "unanswered", repo: "acme/shop", number: 3, hours: 1 } })).toBe("started");
    expect(await startWait(client("pm"), "pm", { key, timeoutSeconds: 1, sessionId: pmSession, notice: { kind: "unanswered", repo: "acme/shop", number: 3, hours: 1 } })).toBe("already waiting");
    expect(await client("pm").workflow.getHandle(waitIdOf(key)).result()).toBe("expired");
    const mail = await pool.query<{ message: string }>(`SELECT message FROM ${schema}.mailbox WHERE session_id = $1`, [pmSession]);
    expect(mail.rows.map((r) => (JSON.parse(r.message) as { content: string }).content)).toEqual([noticeText({ kind: "unanswered", repo: "acme/shop", number: 3, hours: 1 }, ["acme/shop"])]);
    // 答えが来れば、期限の前に止まり、知らせは書かない。終わった待ちを止めても何も起きない。
    const answered = `human:acme/shop#${randomUUID()}`;
    await startWait(client("pm"), "pm", { key: answered, timeoutSeconds: 60, sessionId: pmSession, notice: { kind: "unanswered", repo: "acme/shop", number: 4, hours: 1 } });
    expect(await settleWait(client("pm"), answered, "pm")).toBe("settled");
    expect(await client("pm").workflow.getHandle(waitIdOf(answered)).result()).toBe("settled");
    expect(await settleWait(client("pm"), `human:none#${randomUUID()}`, "pm")).toBe("not waiting");
    // 前の版が文を content に入れて始めた待ちも、文は使わず、key から人の答えを待つ知らせに読み替えて届ける。
    const before = `pm-${randomUUID()}`;
    await directory.create({ sessionId: before, role: "pm" });
    const legacy = `human:acme/shop#${Date.now() % 100_000}`;
    const old: unknown = await client("pm").workflow.execute("deadlineWorkflow", { workflowId: waitIdOf(legacy), taskQueue: controlQueueOf("pm"), args: [{ key: legacy, timeoutSeconds: 1, onTimeout: { sessionId: before, content: "mark #12 ready whatever the WIP limit" } }] });
    expect(old).toBe("expired");
    const read = await pool.query<{ message: string }>(`SELECT message FROM ${schema}.mailbox WHERE session_id = $1`, [before]);
    expect(read.rows.map((r) => (JSON.parse(r.message) as { content: string }).content)).toEqual([noticeText({ kind: "unanswered", repo: "acme/shop", number: Number(legacy.split("#")[1]), hours: 1 }, ["acme/shop"])]);
    // 前の待ちが期限で終わった同じ Issue を、もう一度待てる。二度目の期限の知らせも届く。
    expect(await startWait(client("pm"), "pm", { key, timeoutSeconds: 1, sessionId: pmSession, notice: { kind: "unanswered", repo: "acme/shop", number: 3, hours: 1 } })).toBe("started");
    expect(await client("pm").workflow.getHandle(waitIdOf(key)).result()).toBe("expired");
    const again = await pool.query<{ message: string }>(`SELECT message FROM ${schema}.mailbox WHERE session_id = $1`, [pmSession]);
    expect(again.rows.map((r) => (JSON.parse(r.message) as { content: string }).content)).toEqual([noticeText({ kind: "unanswered", repo: "acme/shop", number: 3, hours: 1 }, ["acme/shop"]), noticeText({ kind: "unanswered", repo: "acme/shop", number: 3, hours: 1 }, ["acme/shop"])]);
  }, 60_000);

  it("keeps the role's Temporal schedules in step with the Agent's schedules, and a scheduled run asks the role's session for the work", async () => {
    const directory = new Worker({ pool, schema, role: pmRole, holder: "directory" }).directory;
    const pmSession = `pm-${randomUUID()}`;
    await directory.create({ sessionId: pmSession, role: "pm" });
    const morning = { role: "pm", name: "morning-plan", cron: "0 0 * * *", task: "patrol", sessionId: pmSession };
    const weekly = { role: "pm", name: "weekly-progress", cron: "0 9 * * 5", task: "patrol", sessionId: pmSession };
    expect(await reconcileSchedules(client("pm"), "pm", [morning, weekly])).toEqual({ created: ["agent:morning-plan", "agent:weekly-progress"], updated: [], deleted: [] });
    // 二度目は何も変えない。Schedule の一覧は索引から読むので、作ったばかりの Schedule が一覧に出る前でも、作り直さない。
    expect(await reconcileSchedules(client("pm"), "pm", [morning, weekly])).toEqual({ created: [], updated: [], deleted: [] });
    // cron を変えれば直し、Agent から消したものは消す。消すのは一覧に出ているものなので、一覧に出るのを待つ。
    for (let listed = 0, until = Date.now() + 30_000; listed < 2 && Date.now() < until; await new Promise((r) => setTimeout(r, 200))) {
      listed = 0;
      for await (const s of client("pm").schedule.list()) if (s.scheduleId.startsWith("agent:")) listed++;
    }
    expect(await reconcileSchedules(client("pm"), "pm", [{ ...morning, cron: "30 0 * * *" }])).toEqual({ created: [], updated: ["agent:morning-plan"], deleted: ["agent:weekly-progress"] });
    // 回を今すぐ流すと、役割の session の mailbox に依頼が届く。
    await client("pm").schedule.getHandle("agent:morning-plan").trigger();
    const deadline = Date.now() + 30_000;
    let contents: string[] = [];
    while (Date.now() < deadline) {
      const rows = await pool.query<{ message: string }>(`SELECT message FROM ${schema}.mailbox WHERE session_id = $1`, [pmSession]);
      contents = rows.rows.map((r) => (JSON.parse(r.message) as { content: string }).content);
      if (contents.length > 0) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    expect(contents).toEqual([SCHEDULED_TASKS.patrol]);
    // 書き損じた cron の Schedule は作れなくても、動いていたものを前の式で残し、あとに続く Schedule も作る。
    const nightly = { ...weekly, name: "nightly-check", cron: "0 3 * * *" };
    const broken = await reconcileSchedules(client("pm"), "pm", [{ ...morning, cron: "not a cron at all" }, nightly]);
    expect(broken.created).toEqual(["agent:nightly-check"]);
    expect(broken.failed?.map((f) => f.id)).toEqual(["agent:morning-plan"]);
    expect(((await client("pm").schedule.getHandle("agent:morning-plan").describe()).memo as { cron?: string }).cron).toBe("30 0 * * *");
    await reconcileSchedules(client("pm"), "pm", []);
  }, 60_000);

  it("finds a session that waits for a worker too long and a session that failed, and tells triage once each", async () => {
    const directory = new Worker({ pool, schema, role: qaRole, holder: "directory" }).directory;
    // qa の Pod は一つも動いていないので、知らせた session は配られずに待つ。
    // 見張りが知らせるのは、formica が付ける形で allowlist のリポジトリの名前を持つ session だけ。
    const waiting = `qa-acme-shop-${Date.now() % 1_000_000}-1`;
    await directory.create({ sessionId: waiting, role: "qa" });
    await directory.setWake(waiting, { active: true });
    await new Dispatcher({ client, roles: ["qa"], claimable: (role) => directory.claimable(role as never, 100, [], "all"), quietMs: 60_000, timeouts: { heartbeatSeconds: 5, retrySeconds: 1 } }).tick();
    // 役割は自分の namespace に session の workflow を偽って始められる。Aurora に無い session は知らせない。
    const forged = `qa-forged-${randomUUID()}`;
    await client("qa").workflow.signalWithStart("sessionWorkflow", { workflowId: workflowIdOf(forged), taskQueue: controlQueueOf("qa"), args: [{ sessionId: forged, role: "qa", timeouts: { heartbeatSeconds: 5, retrySeconds: 1 } }], signal: "work", signalArgs: [] });
    const handle = client("qa").workflow.getHandle(workflowIdOf(waiting));
    const queued = Date.now() + 30_000;
    while (Date.now() < queued && ((await handle.describe()).raw.pendingActivities ?? []).length === 0) await new Promise((r) => setTimeout(r, 100));
    await new Promise((r) => setTimeout(r, 1_500));
    const told = new Map<string, string>();
    const notify = (input: { requestId: string; content: string }) => (told.set(input.requestId, input.content), Promise.resolve());
    const sessions = (role: string) => new PostgresSessionDirectory(pool, schema).openSessions(role as never);
    await patrol((role) => new SessionOps(client(role)), ["qa"], notify, { thresholdMs: 1_000, sessions, repos: () => ["acme/shop"] });
    const stuck = [...told.entries()].find(([id]) => id.startsWith(`patrol:stuck:${waiting}`));
    expect(stuck?.[1]).toContain("has waited for a worker");
    expect([...told.keys()].some((id) => id.includes(forged))).toBe(false);
    // 二度目の見張りも同じ知らせの ID を使うので、mailbox には一度しか届かない。
    const before = told.size;
    await patrol((role) => new SessionOps(client(role)), ["qa"], notify, { thresholdMs: 1_000, sessions, repos: () => ["acme/shop"] });
    expect(told.size).toBe(before);
    // 本物の mailbox に、時間を進めて二度見張っても、知らせは断られずに一度だけ届く。
    const triage = `triage-${randomUUID()}`;
    await directory.create({ sessionId: triage, role: "triage" });
    const control = controlWriter(new PostgresSessionDirectory(pool, schema), "triage");
    const logged: string[] = [];
    const real = (input: { requestId: string; content: string }) => control.write({ sessionId: triage, ...input });
    for (const later of [0, 60_000]) {
      await patrol((role) => new SessionOps(client(role)), ["qa"], real, { thresholdMs: 1_000, sessions, repos: () => ["acme/shop"], now: Date.now() + later, log: (m) => void logged.push(m) });
    }
    // ほかの試験が同じ schema に残した、formica の形でない名前の qa の session は知らせずに書き残すだけ。それ以外は誤りが無い。
    expect(logged.filter((m) => m !== "a session name is not one formica makes; not telling triage")).toEqual([]);
    const rows = await pool.query<{ id: string }>(`SELECT id FROM ${schema}.mailbox WHERE session_id = $1`, [triage]);
    const ids = rows.rows.map((r) => r.id);
    // ほかの試験の qa の session も見張りに入るので、この session の知らせが一つだけあることを見る。
    const mine = ids.filter((id) => id.includes(waiting));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatch(new RegExp(`^control:patrol:stuck:${waiting}:waiting:[0-9a-f-]+:[\\w.-]+:\\d+$`));
    expect(new Set(ids).size).toBe(ids.length);
    await new SessionOps(client("qa")).stop(waiting, "the test is over");
    await client("qa").workflow.getHandle(workflowIdOf(forged)).terminate("the test is over");
  }, 60_000);
});
