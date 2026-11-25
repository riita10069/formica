import type { JsonValue } from "@earendil-works/chord/json";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { MemoryObjectStore, type MailboxMessage, type SessionDirectory } from "@formica/core";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider, SandboxRouter, snapshotWorktree } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { sh } from "../src/checks.ts";
import { OpaAdoption } from "../src/loops/adoption.ts";
import { JobEvaluations, type Evaluations } from "../src/loops/evaluation.ts";
import { decideMeta } from "../src/loops/scorer.ts";
import { tmpdir } from "node:os";
import { createRemoteReplyTask } from "../src/remote.ts";
import { MetaDoc, metaRole } from "../src/roles/meta.ts";
import { RemoteSettled } from "../src/signals.ts";
import { FakeClock } from "./clock.ts";

const adoptionDir = fileURLToPath(new URL("../../../fixed-layer/examples/adoption/", import.meta.url));
const policies = async () => {
  const out: Record<string, string> = {};
  for (const name of await readdir(adoptionDir)) if (name.endsWith(".rego") && !name.endsWith("_test.rego")) out[name] = await readFile(`${adoptionDir}${name}`, "utf8");
  return out;
};

async function runWeek(path: string, sneak?: string, move?: string, stopOnPublish = false, oldFails = false, ci = "success", baseFails = false) {
  let stopped = false;
  const files = await loadPolicyFiles();
  const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
  // 日曜 12 時。meta は土曜の 18 時に動く。
  const clock = new FakeClock(Date.UTC(2026, 10, 22, 12, 0, 0));
  const objects = new MemoryObjectStore();
  const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
  const seed = await router.heavy("seed");
  await sh(seed.env, "git init -q . && mkdir -p packages fixed-layer/schema && echo a > packages/a.ts && echo s > fixed-layer/schema/x && git add . && git -c user.name=x -c user.email=x@x commit -qm base", context);
  const base = await snapshotWorktree(seed.env, objects, { workdir: seed.env.cwd, prefix: "base" }, context);
  const publisherRequests: Record<string, unknown>[] = [];
  const toPm: MailboxMessage[] = [];
  const relay: { deliver?: (m: MailboxMessage) => Promise<void> } = {};
  const directory = {
    create: () => Promise.resolve(),
    send: (_id: string, sessionId: string, message: MailboxMessage) => {
      if (sessionId === "pm") toPm.push(message);
      if (message.kind === "submit" && message.replyTo !== undefined) {
        const data = message.entry?.data as Record<string, unknown>;
        publisherRequests.push(data);
        // 人間が PR を作られたあとで停止スイッチを入れたことにする。
        if (stopOnPublish && data.op === "publish") stopped = true;
        const result: Record<string, string | number | boolean> = data.op === "base" ? { sha: base.sha, bundleKey: base.bundleKey } : data.op === "publish" ? { pr: 7, ci, merged: false } : { merged: true };
        const replyTo = message.replyTo;
        const value: JsonValue = baseFails && data.op === "base" ? { status: "unanswered", reason: "clone failed" } : { status: "done", result };
        setTimeout(() => void relay.deliver?.({ kind: "signal", taskId: replyTo.taskId, signal: RemoteSettled.name, key: replyTo.key, value }), 5);
      }
      return Promise.resolve();
    },
  } as unknown as SessionDirectory;
  const order: string[] = [];
  const adoption = new OpaAdoption({ policies, log: objects });
  let candidate: { sha: string; bundleKey: string; base: string; against: string } | undefined;
  // 採点する Job の代わり。点と報告を置き、採否は本物の decideMeta が固定層の Rego と bundle の差分から決める。
  const evaluations: Evaluations = {
    startBenchmark: () => Promise.resolve(),
    benchmarkResult: () => Promise.resolve(undefined),
    startReplay: async (id, variant) => {
      order.push(`start ${id.split("-").at(-1)!}`);
      const run = JobEvaluations.runId(id);
      const old = id.endsWith("old");
      await objects.put(`evaluations/scores/${run}/report.json`, JSON.stringify({ cost: old ? 30 : 29, budget: 30, events: 40, mains: [] }));
      await objects.put(`evaluations/scores/${run}/score.json`, JSON.stringify({ satisfaction: old ? 0.6 : 0.7, tasks: 1, events: 40, budget: 30, from: "f", to: "t", regression: { passed: 0, total: 0 } }));
      if ("candidate" in variant) candidate = variant.candidate;
    },
    replayResult: (id) => {
      order.push(`result ${id.split("-").at(-1)!}`);
      if (oldFails && id.endsWith("old")) return Promise.resolve("failed" as const);
      return Promise.resolve(id.endsWith("old") ? { satisfaction: 0.6, cost: 30, budget: 30, events: 40 } : { satisfaction: 0.7, cost: 29, budget: 30, events: 40 });
    },
    outerDecision: () => Promise.resolve(undefined),
    metaDecision: async (id) => {
      const c = candidate!;
      return { key: `evaluations/scores/${JobEvaluations.runId(id)}/decision.json`, sha: c.sha, ...(await decideMeta({ objects, adoption, run: JobEvaluations.runId(id), change: { ...c, against: JobEvaluations.runId(c.against) }, workDir: tmpdir() })) };
    },
  };
  const faux = fauxProvider({ provider: "faux-meta" });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("list_config_history", {}), { stopReason: "toolUse" }),
    ...(move === undefined ? [] : [fauxAssistantMessage(fauxToolCall("bash", { command: `${move} && git -c user.name=m -c user.email=m@m commit -qm moved` }), { stopReason: "toolUse" })]),
    ...(sneak === undefined
      ? []
      : [fauxAssistantMessage(fauxToolCall("bash", { command: `echo loosened > ${sneak} && git add -A && git -c user.name=m -c user.email=m@m commit -qm hidden` }), { stopReason: "toolUse" })]),
    fauxAssistantMessage(fauxToolCall("write", { path, content: "changed\n" }), { stopReason: "toolUse" }),
    fauxAssistantMessage(fauxToolCall("propose_change", { title: "Retry flaky checks once", body: "The Inner Loop lost runs to flaky checks.", paths: [path] }), { stopReason: "toolUse" }),
    fauxAssistantMessage("Proposed."),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const services = { sessionId: "meta", directory };
  const role = metaRole({
    models,
    model: { provider: "faux-meta", modelId: faux.getModel().id },
    rules: () => (stopped ? { ...exampleRules, stop: { ...exampleRules.stop, meta: true } } : exampleRules),
    policy: () => policy,
    objects,
    router,
    configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) } as never,
    sessions: { pm: "pm", triage: "triage", publisher: "publisher" },
    evaluations,
    innerResults: () => Promise.resolve([]),
    formicaRepo: "acme/formica",
    now: clock.now,
    setTimer: clock.setTimer,
  });
  const opened = await role.open({ sessionId: "meta", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
  relay.deliver = async (message) => {
    if (message.kind === "signal") await opened.harness.signal(message.taskId as never, RemoteSettled, message.key, message.value as never, context);
  };
  const settle = async () => {
    for (let i = 0; i < 80; i++) {
      const wake = opened.harness.wake();
      if (wake.active || (wake.at !== undefined && wake.at <= clock.now())) opened.harness.resume();
      await new Promise((r) => setTimeout(r, 10));
    }
  };
  try {
    await settle();
    clock.advance(6 * 24 * 60 * 60 * 1000 + 6 * 60 * 60 * 1000);
    await settle();
    for (let i = 0; i < 3; i++) {
      clock.advance(60_000);
      await settle();
    }
    return { publisherRequests, order, toPm, doc: await opened.harness.snapshot(MetaDoc, context) };
  } finally {
    await opened.harness.close(context);
    await router.close(context);
  }
}

describe("Harness Improvement Loop", () => {
  it("opens a pull request for its own change, replays both versions, and merges when the Rego allows", async () => {
    const { publisherRequests, doc, order, toPm } = await runWeek("packages/harness/src/roles/builder.ts");
    expect(publisherRequests.map((r) => r.op)).toEqual(["base", "publish", "merge"]);
    // merge したら、閉じた PR の Issue を改善された harness で作り直させる。
    expect(toPm).toHaveLength(1);
    expect(toPm[0]).toMatchObject({ kind: "submit", entry: { kind: "formica.harness-improved" } });
    // 今の版の再生が終わってから、候補の再生を始める。
    expect(order.slice(0, 3)).toEqual(["start old", "result old", "start new"]);
    expect(publisherRequests[1]).toMatchObject({ repo: "acme/formica", merge: false });
    expect(doc?.decisions).toEqual([expect.objectContaining({ allow: true, reasons: [] })]);
  });

  it("leaves changes to the fixed layer schema to a human Code Owner", async () => {
    const { publisherRequests, doc } = await runWeek("fixed-layer/schema/x");
    expect(publisherRequests.map((r) => r.op)).toEqual(["base", "publish", "comment"]);
    expect(doc?.decisions[0]?.allow).toBe(false);
    expect(doc?.changes[0]?.paths).toEqual(["fixed-layer/schema/x"]);
  });

  it("starts no evaluation and asks for no merge once the stop switch is flipped mid-week", async () => {
    const { publisherRequests, order } = await runWeek("packages/a.ts", undefined, undefined, true);
    expect(publisherRequests.map((r) => r.op)).toEqual(["base", "publish"]);
    expect(order).toEqual([]);
  });

  it("replays nothing when the pull request's CI failed, and says why on the pull request", async () => {
    const { publisherRequests, order, doc } = await runWeek("packages/a.ts", undefined, undefined, false, false, "failure");
    expect(order.filter((o) => o.startsWith("start"))).toEqual([]);
    expect(publisherRequests.map((r) => r.op)).toEqual(["base", "publish", "comment"]);
    expect(doc?.decisions[0]).toMatchObject({ allow: false, reasons: [expect.stringContaining("CI did not pass")] });
  });

  it("asks for no improvement in a week whose base of formica could not be fetched", async () => {
    const { publisherRequests, order, doc } = await runWeek("packages/a.ts", undefined, undefined, false, false, "success", true);
    expect(publisherRequests.map((r) => r.op)).toEqual(["base"]);
    expect(order).toEqual([]);
    expect(doc?.changes).toEqual([]);
    expect(doc?.decisions[0]).toMatchObject({ allow: false, reasons: [expect.stringContaining("base of formica")] });
  });

  it("does not replay the candidate when the replay of the current formica failed", async () => {
    const { publisherRequests, order, doc } = await runWeek("packages/a.ts", undefined, undefined, false, true);
    expect(order.filter((o) => o.startsWith("start"))).toEqual(["start old"]);
    expect(publisherRequests.map((r) => r.op)).toEqual(["base", "publish"]);
    expect(doc?.decisions[0]).toMatchObject({ allow: false, reasons: [expect.stringContaining("current formica failed")] });
  });

  it("sees a file moved out of the fixed layer by its old path too", async () => {
    const { doc } = await runWeek("packages/a.ts", undefined, "git mv fixed-layer/schema/x packages/moved-x");
    expect(doc?.changes[0]?.paths).toEqual(expect.arrayContaining(["fixed-layer/schema/x", "packages/moved-x"]));
    expect(doc?.decisions[0]?.allow).toBe(false);
  });

  it("sees a fixed layer change committed earlier with bash, not only the last commit", async () => {
    const { publisherRequests, doc } = await runWeek("packages/a.ts", "fixed-layer/schema/x");
    expect(doc?.changes[0]?.paths).toEqual(["fixed-layer/schema/x", "packages/a.ts"]);
    expect(doc?.decisions[0]?.allow).toBe(false);
    expect(publisherRequests.map((r) => r.op)).toEqual(["base", "publish", "comment"]);
  });
});
