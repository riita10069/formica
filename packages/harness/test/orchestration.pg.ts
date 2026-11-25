import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { createRegistry, defineExtension, defineTask, Harness } from "@earendil-works/pi-durable";
import { Dispatcher, namespaceOf, runRoleWorker, SEARCH_ATTRIBUTES, startDevServer, workflowIdOf } from "@formica/orchestration";
import { createPool, migrate } from "@formica/storage-postgres";
import { Client, Connection } from "@temporalio/client";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { driveActivities, readRemote, sendRemote, Worker, type RoleRuntime, type SessionServices } from "../src/index.ts";
import { RemoteSettled } from "../src/signals.ts";

const pool = createPool({ connectionString: inject("pgUrl"), max: 30 });
const schema = "formica_orchestration_test";
let server: Awaited<ReturnType<typeof startDevServer>>;
let connection: Connection;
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
  server = await startDevServer(["pm", "planner"]);
  connection = await Connection.connect({ address: server.address });
}, 120_000);
afterAll(async () => {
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

      // Pod が止まると、session を閉じて lease を手放し、Temporal が別の worker に配り直す。
      second = pod(pmRole, "pm-pod-2", 60_000);
      await first.stop();
      await until(() => Promise.resolve(second!.worker.openSessions.includes(pmSession)), dispatcher);
    } finally {
      await first.stop().catch(() => undefined);
      await second?.stop();
    }
  }, 120_000);
});
