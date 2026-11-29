import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { MemoryObjectStore, type MailboxMessage, type SessionDirectory } from "@formica/core";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { GitHubClient } from "@formica/connectors";
import { MockGitHub } from "@formica/mocks";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { OpaAdoption } from "../src/loops/adoption.ts";
import { JobEvaluations, type Evaluations } from "../src/loops/evaluation.ts";
import { decideMeta } from "../src/loops/scorer.ts";
import { tmpdir } from "node:os";
import { createRemoteReplyTask } from "../src/remote.ts";
import { MetaDoc, metaRole } from "../src/roles/meta.ts";
import { FakeClock } from "./clock.ts";

const adoptionDir = fileURLToPath(new URL("../../../fixed-layer/examples/adoption/", import.meta.url));
const policies = async () => {
  const out: Record<string, string> = {};
  for (const name of await readdir(adoptionDir)) if (name.endsWith(".rego") && !name.endsWith("_test.rego")) out[name] = await readFile(`${adoptionDir}${name}`, "utf8");
  return out;
};

async function runWeek(path: string, sneak?: string, move?: string, stopOnPublish = false, oldFails = false, ci: "success" | "failure" = "success", baseFails = false) {
  const files = await loadPolicyFiles();
  // Meta が PR を出す formica 自身のリポジトリも、allowlist に載せる。載っていなければ、信頼ポリシーが push を拒む。
  const rules = { ...exampleRules, allowlist: { ...exampleRules.allowlist, repos: [...exampleRules.allowlist.repos, "acme/formica"] } };
  const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules, tools: TOOL_CATALOG });
  // 日曜 12 時。meta は土曜の 18 時に動く。
  const clock = new FakeClock(Date.UTC(2026, 10, 22, 12, 0, 0));
  const objects = new MemoryObjectStore();
  const provider = new LocalDaemonProvider();
  const router = new SandboxRouter({ provider, pool: "node", idleMs: 60_000 });
  // 先週の候補の commit が作業ツリーに残らないよう、週の始めに sandbox を捨てる。前の週の sandbox を置いておき、捨てられるかを見る。
  const stale = await router.heavy("meta");
  await stale.env.exec(["sh", "-c", "echo rejected > last-week.txt"], undefined, context);
  // formica 自身のリポジトリ。Meta は自分の App でこれを取り、PR を出す。
  const seed = mkdtempSync(join(tmpdir(), "formica-seed-"));
  mkdirSync(join(seed, "packages"));
  mkdirSync(join(seed, "fixed-layer/schema"), { recursive: true });
  writeFileSync(join(seed, "packages/a.ts"), "a\n");
  writeFileSync(join(seed, "fixed-layer/schema/x"), "s\n");
  const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", ciDelayMs: 5, apps: { ghs_meta: "formica-meta[bot]" }, requiredStatuses: { "acme/formica": ["formica/scorer"] } });
  github.createRepo("acme/formica", seed);
  github.setCiConclusion("acme/formica", ci);
  const server = await github.listen(0);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const identity = {
    login: "formica-meta[bot]",
    github: new GitHubClient({ baseUrl: url, token: () => Promise.resolve("ghs_meta") }),
    // 土台が取れない週は、git に通らないトークンで真似る。
    git: { baseUrl: url, token: () => Promise.resolve(baseFails ? "nope" : "ghs_meta") },
  };
  const toPm: MailboxMessage[] = [];
  const directory = {
    create: () => Promise.resolve(),
    send: (_id: string, sessionId: string, message: MailboxMessage) => {
      if (sessionId === "pm") toPm.push(message);
      return Promise.resolve();
    },
  } as unknown as SessionDirectory;
  // 人間が PR を作られたあとで停止スイッチを入れたことにする。
  const stopped = () => stopOnPublish && github.recorded.some((r) => r.action === "pull_request.create");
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
    rules: () => (stopped() ? { ...rules, stop: { ...rules.stop, meta: true } } : rules),
    policy: () => policy,
    objects,
    router,
    configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) } as never,
    evaluations,
    innerResults: () => Promise.resolve([]),
    formicaRepo: "acme/formica",
    identity,
    now: clock.now,
    setTimer: clock.setTimer,
  });
  const opened = await role.open({ sessionId: "meta", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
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
    for (let i = 0; i < 4; i++) {
      clock.advance(60_000);
      await settle();
    }
    // 遅い runner では、mock の CI と採点の待ちがまだ終わっていないことがある。採否が書かれるまで、一分ずつ進めて待つ。
    // 止める switch が入った週は採否を書かないので待たない。待つと 30 回分の settle で試験の時間切れになる。
    for (let i = 0; i < 30 && !stopped() && ((await opened.harness.snapshot(MetaDoc, context))?.decisions.length ?? 0) === 0; i++) {
      clock.advance(60_000);
      await settle();
    }
    // GitHub に残ったのは、Meta の App が書いたものだけ。merge するのは、採点する Job の status がそろったときの GitHub。
    const written = github.recorded.map((r) => (r.action === "issue.comment" ? `comment: ${String(r.detail.body).split("\n")[1] ?? ""}` : r.action));
    return { written, order, toPm, doc: await opened.harness.snapshot(MetaDoc, context), leftover: provider.claims.filter((k) => k === "meta").length };
  } finally {
    await opened.harness.close(context);
    await router.close(context);
    await github.close();
  }
}

// 一週間の流れを偽の時計で進め、mock の GitHub の CI も待つので、既定の 5 秒では足りない。
describe("Harness Improvement Loop", { timeout: 30_000 }, () => {
  it("opens a pull request for its own change with its own app, replays both versions, and leaves the merge to the ruleset", async () => {
    const { written, doc, order, toPm, leftover } = await runWeek("packages/harness/src/roles/builder.ts");
    // 先週の sandbox は捨て、この週の土台から新しく取った。
    expect(leftover).toBe(2);
    expect(written).toEqual(["pull_request.create", "pull_request.auto_merge"]);
    // merge しても、新しいイメージが動くまでは改善を知らせない。古い builder で作り直させないため。
    expect(toPm).toEqual([]);
    // 今の版の再生が終わってから、候補の再生を始める。
    expect(order.slice(0, 3)).toEqual(["start old", "result old", "start new"]);
    expect(doc?.decisions).toEqual([expect.objectContaining({ allow: true, reasons: [] })]);
  });

  it("leaves changes to the fixed layer schema to a human Code Owner", async () => {
    const { written, doc } = await runWeek("fixed-layer/schema/x");
    expect(written).toEqual(["pull_request.create", "pull_request.auto_merge", expect.stringMatching(/^comment: /)]);
    expect(doc?.decisions[0]?.allow).toBe(false);
    expect(doc?.changes[0]?.paths).toEqual(["fixed-layer/schema/x"]);
  });

  it("starts no evaluation once the stop switch is flipped mid-week", async () => {
    const { written, order } = await runWeek("packages/a.ts", undefined, undefined, true);
    expect(written).toEqual(["pull_request.create", "pull_request.auto_merge"]);
    expect(order).toEqual([]);
  });

  it("replays nothing when the pull request's CI failed, and says why on the pull request", async () => {
    const { written, order, doc } = await runWeek("packages/a.ts", undefined, undefined, false, false, "failure");
    expect(order.filter((o) => o.startsWith("start"))).toEqual([]);
    expect(written).toEqual(["pull_request.create", "pull_request.auto_merge", expect.stringContaining("CI did not pass")]);
    expect(doc?.decisions[0]).toMatchObject({ allow: false, reasons: [expect.stringContaining("CI did not pass")] });
  });

  it("asks for no improvement in a week whose base of formica could not be fetched", async () => {
    const { written, order, doc } = await runWeek("packages/a.ts", undefined, undefined, false, false, "success", true);
    expect(written).toEqual([]);
    expect(order).toEqual([]);
    expect(doc?.changes).toEqual([]);
    expect(doc?.decisions[0]).toMatchObject({ allow: false, reasons: [expect.stringContaining("base of formica")] });
  });

  it("does not replay the candidate when the replay of the current formica failed", async () => {
    const { written, order, doc } = await runWeek("packages/a.ts", undefined, undefined, false, true);
    expect(order.filter((o) => o.startsWith("start"))).toEqual(["start old"]);
    expect(written).toEqual(["pull_request.create", "pull_request.auto_merge"]);
    expect(doc?.decisions[0]).toMatchObject({ allow: false, reasons: [expect.stringContaining("current formica failed")] });
  });

  it("sees a file moved out of the fixed layer by its old path too", async () => {
    const { doc } = await runWeek("packages/a.ts", undefined, "git mv fixed-layer/schema/x packages/moved-x");
    expect(doc?.changes[0]?.paths).toEqual(expect.arrayContaining(["fixed-layer/schema/x", "packages/moved-x"]));
    expect(doc?.decisions[0]?.allow).toBe(false);
  });

  it("sees a fixed layer change committed earlier with bash, not only the last commit", async () => {
    const { written, doc } = await runWeek("packages/a.ts", "fixed-layer/schema/x");
    expect(doc?.changes[0]?.paths).toEqual(["fixed-layer/schema/x", "packages/a.ts"]);
    expect(doc?.decisions[0]?.allow).toBe(false);
    expect(written).toEqual(["pull_request.create", "pull_request.auto_merge", expect.stringMatching(/^comment: /)]);
  });
});

describe("decideMeta", () => {
  it("does not adopt a candidate when the scorer could not count the current formica's cost from the Bedrock records", async () => {
    const objects = new MemoryObjectStore();
    // 数えられなかった費用は Infinity で、JSON にすると null になる。
    for (const [id, cost] of [["old", Number.POSITIVE_INFINITY], ["new", 20]] as const) {
      await objects.put(`evaluations/scores/${id}/report.json`, JSON.stringify({ cost, budget: 30, events: 40, mains: [] }));
      await objects.put(`evaluations/scores/${id}/score.json`, JSON.stringify({ satisfaction: id === "old" ? 0.6 : 0.9, tasks: 1, events: 40, budget: 30, from: "f", to: "t", regression: { passed: 0, total: 0 } }));
    }
    const adoption = new OpaAdoption({ policies, log: objects });
    const decision = await decideMeta({ objects, adoption, run: "new", change: { sha: "abc", bundleKey: "none", base: "def", against: "old" }, workDir: tmpdir() });
    expect(decision.allow).toBe(false);
    expect(decision.reasons.join(" ")).toContain("the cost of the evaluation old could not be counted");
  });
});
