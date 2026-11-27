import { readFileSync } from "node:fs";
import { MemoryObjectStore } from "@formica/core";
import { describe, expect, it, vi } from "vitest";
import { budgetArg, configsKey, EvaluationBusy, JobEvaluations, plantedIn } from "../src/loops/evaluation.ts";
import { clearRun } from "../src/loops/run-marks.ts";
import { PrefixedObjectStore } from "@formica/core";
import { jobManifest, type JobSpec, type JobState } from "../src/loops/jobs.ts";

function setup() {
  const started = new Map<string, JobSpec>();
  const states = new Map<string, JobState>();
  const objects = new MemoryObjectStore();
  const evaluations = new JobEvaluations({
    jobs: {
      start: (name, spec) => (started.set(name, spec), Promise.resolve()),
      state: (name) => Promise.resolve(states.get(name) ?? "running"),
      active: () => Promise.resolve([...started.entries()].filter(([name]) => !["succeeded", "failed", "gone"].includes(states.get(name) ?? "running")).map(([name, spec]) => ({ name, candidate: spec.args[0] === "candidate" }))),
      stop: (name) => (states.set(name, "gone"), Promise.resolve()),
    },
    objects,
    configs: {
      active: (role: string) => Promise.resolve(role === "builder" ? { role: "builder", version: 1, data: { instructions: "one", skills: [], tools: {} }, author: "outer", reason: "", active: true } : undefined),
      history: () => Promise.resolve([{ role: "builder", version: 2, data: { instructions: "two", skills: [], tools: {} }, author: "outer", reason: "", active: false }]),
    } as never,
    runnerImage: "registry/formica/harness:main",
    scorerImage: "registry/formica/fixed/evaluator:v1",
    runnerServiceAccount: "formica-evaluation-runner",
    scorerServiceAccount: "formica-evaluation-scorer",
  });
  // 評価の一回の id は、始めるときに乱数を足して置き場に覚える。
  const runOf = async (id: string) => (JSON.parse(new TextDecoder().decode(await objects.get(`evaluations/ids/${JobEvaluations.idBase(id)}.json`))) as { run: string }).run;
  return { started, states, objects, evaluations, runOf };
}

describe("JobEvaluations", () => {
  it("runs the formica under test and the fixed scorer as two jobs with different identities", async () => {
    const { started, states, evaluations, runOf } = setup();
    await evaluations.startReplay("meta-1-old", { ref: "current", from: "f", to: "t", budget: 30 });
    // 候補は、ほかの評価が走っている間は始めない。
    await expect(
      evaluations.startReplay("meta-1-new", { candidate: { sha: "a".repeat(40), bundleKey: "bundles/meta/a.bundle", base: "b".repeat(40), against: "meta-1-old" }, from: "f", to: "t", budget: 30 }),
    ).rejects.toBeInstanceOf(EvaluationBusy);
    for (const name of started.keys()) states.set(name, "succeeded");
    // 今の版の結果を読むと、その評価の印が外れる。
    await evaluations.replayResult("meta-1-old");
    await evaluations.startReplay("meta-1-new", { candidate: { sha: "a".repeat(40), bundleKey: "bundles/meta/a.bundle", base: "b".repeat(40), against: "meta-1-old" }, from: "f", to: "t", budget: 30 });
    const id = await runOf("meta-1-new");
    expect(id).toMatch(/^meta-1-new-[0-9a-f]{8}-[0-9a-f]{8}$/);
    const run = started.get(`formica-${id}-run`)!;
    const score = started.get(`formica-${id}-score`)!;
    expect(run).toMatchObject({ image: "registry/formica/harness:main", serviceAccountName: "formica-evaluation-runner" });
    expect(run.args.slice(0, 6)).toEqual(["candidate", "--bundle", "bundles/meta/a.bundle", "--sha", "a".repeat(40), "--"]);
    expect(run.args).toContain("replay");
    // 候補が走っている間は、ほかの評価も始めない。
    await expect(evaluations.startBenchmark("outer-9-builder-baseline", { role: "builder" })).rejects.toBeInstanceOf(EvaluationBusy);
    expect(score).toEqual({ image: "registry/formica/fixed/evaluator:v1", serviceAccountName: "formica-evaluation-scorer", args: ["score", "--run", id, "--kind", "replay", "--from", "f", "--to", "t", "--budget", "30", "--adopt", "meta", "--against", await runOf("meta-1-old"), "--bundle", "bundles/meta/a.bundle", "--sha", "a".repeat(40), "--base", "b".repeat(40)],
    });
  });

  it("puts the mark of the current version replayed from the base source where the candidate's goes, without adding scorer arguments", async () => {
    const { started, objects, evaluations, runOf } = setup();
    // 土台の bundle の key は、fetchBranch が Meta の App で取った formica の main を置く形にする。
    const bundleKey = `bases/meta/riita10069/formica/${"b".repeat(40)}.bundle`;
    await evaluations.startReplay("meta-2-old", { ref: "current", source: { sha: "b".repeat(40), bundleKey }, from: "f", to: "t", budget: 30 });
    const id = await runOf("meta-2-old");
    expect(started.get(`formica-${id}-run`)!.args[0]).toBe("candidate");
    // 流す Job の bundle の引数は、admission policy が受ける形に合う。合わないと、本物の cluster では Job が作れず、Meta の候補が
    // 一度も評価されない。
    const { readFileSync } = await import("node:fs");
    const policy = readFileSync(new URL("../../../deploy/jobs/evaluation.yaml", import.meta.url), "utf8");
    const pattern = /args\[0\] == 'candidate' &&\s*variables\.pod\.containers\[0\]\.args\[1\] == '--bundle' && variables\.pod\.containers\[0\]\.args\[2\]\.matches\('([^']+)'\)/.exec(policy)?.[1];
    expect(pattern).toBeDefined();
    expect(started.get(`formica-${id}-run`)!.args[2]).toBe(bundleKey);
    expect(new RegExp(pattern!.replace(/\\\\/g, "\\")).test(bundleKey)).toBe(true);
    // 今の版でも、base のソースで流すなら印は候補の置き場にある。採点する Job は両方の置き場を読む。引数は admission policy が
    // 固めた形のままにする。
    expect(started.get(`formica-${id}-score`)!.args).toEqual(["score", "--run", id, "--kind", "replay", "--from", "f", "--to", "t", "--budget", "30"]);
    expect(await objects.get(`evaluations/locks/candidate/${id}.json`)).toBeDefined();
    expect(await objects.get(`evaluations/locks/trusted/${id}.json`)).toBeUndefined();
  });

  it("keeps a Meta candidate and another evaluation apart even when both check at the same moment", async () => {
    // Job の一覧には、まだどちらの Job も出ていない。置き場の印だけで、後から来た方が気づく。
    const fresh = setup();
    await fresh.objects.put("evaluations/locks/trusted/someone-else.json", JSON.stringify({ at: Date.now(), active: true }));
    await expect(
      fresh.evaluations.startReplay("meta-5-new", { candidate: { sha: "a".repeat(40), bundleKey: "bundles/meta/a.bundle", base: "b".repeat(40), against: "meta-5-old" }, from: "f", to: "t", budget: 30 }),
    ).rejects.toBeInstanceOf(EvaluationBusy);
    // 候補の印が先にあれば、ほかの評価も始めない。古い印は切れる。
    const other = setup();
    await other.objects.put("evaluations/locks/candidate/c.json", JSON.stringify({ at: Date.now(), active: true }));
    await expect(other.evaluations.startBenchmark("outer-6-builder-baseline", { role: "builder" })).rejects.toBeInstanceOf(EvaluationBusy);
    // 断られた評価は、置き場に何も書かない。書くと、動いている評価の候補のコードがその置き場を見つけて報告を仕込める。
    expect((await other.objects.list("evaluations/runs/")).filter((key) => key.endsWith("configs.json"))).toEqual([]);
    await other.objects.put("evaluations/locks/candidate/c.json", JSON.stringify({ at: Date.now() - 7 * 60 * 60 * 1000, active: true }));
    await other.evaluations.startBenchmark("outer-6-builder-baseline", { role: "builder" });
    expect((await other.objects.list("evaluations/runs/")).filter((key) => key.endsWith("configs.json"))).toHaveLength(1);
  });

  it("keeps the time of a running evaluation's mark when it is started again, so the scorer counts all the candidate spent", async () => {
    const { objects, evaluations, runOf } = setup();
    const candidate = { candidate: { sha: "a".repeat(40), bundleKey: "bundles/meta/a.bundle", base: "b".repeat(40), against: "meta-3-old" }, from: "f", to: "t", budget: 30 };
    await evaluations.startReplay("meta-3-new", candidate);
    const key = `evaluations/locks/candidate/${await runOf("meta-3-new")}.json`;
    await objects.put(key, JSON.stringify({ at: Date.now() - 60_000, active: true }));
    const before = new TextDecoder().decode(await objects.get(key));
    await evaluations.startReplay("meta-3-new", candidate);
    expect(new TextDecoder().decode(await objects.get(key))).toBe(before);
  });

  it("removes the jobs of an evaluation it gives up on, and lets the next one start once the candidate's pod has had time to stop", async () => {
    const { states, evaluations, runOf } = setup();
    await evaluations.startReplay("meta-4-new", { candidate: { sha: "a".repeat(40), bundleKey: "bundles/meta/a.bundle", base: "b".repeat(40), against: "meta-4-old" }, from: "f", to: "t", budget: 30 });
    await expect(evaluations.startBenchmark("outer-4-builder-baseline", { role: "builder" })).rejects.toBeInstanceOf(EvaluationBusy);
    await evaluations.abandon("meta-4-new");
    const run = await runOf("meta-4-new");
    expect([states.get(`formica-${run}-run`), states.get(`formica-${run}-score`)]).toEqual(["gone", "gone"]);
    // 候補の Pod は止める印を見るまでしばらく動くので、その間はほかの評価を始めない。
    await expect(evaluations.startBenchmark("outer-4-builder-baseline", { role: "builder" })).rejects.toBeInstanceOf(EvaluationBusy);
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 11 * 60 * 1000);
      await evaluations.startBenchmark("outer-4-builder-baseline", { role: "builder" });
      // 終わった評価をやめても、外れた印はよみがえらせず、ほかの評価を待たせない。
      const finished = await runOf("outer-4-builder-baseline");
      for (const name of [...states.keys(), `formica-${finished}-run`, `formica-${finished}-score`]) if (name.includes(finished)) states.set(name, "succeeded");
      await evaluations.benchmarkResult("outer-4-builder-baseline");
      await evaluations.abandon("outer-4-builder-baseline");
      await evaluations.startBenchmark("outer-5-builder-baseline", { role: "builder" });
    } finally {
      vi.useRealTimers();
    }
    // 始めていない評価をやめても何も起きない。
    await evaluations.abandon("never-started");
  });

  it("copies the configurations the run compares, so the run never reads the production database", async () => {
    const { started, states, objects, evaluations, runOf } = setup();
    await evaluations.startBenchmark("outer-2-builder-2", { role: "builder", version: 2 });
    const snapshot = JSON.parse(new TextDecoder().decode(await objects.get(`evaluations/runs/${await runOf("outer-2-builder-2")}/configs.json`))) as Record<string, { version: number }>;
    expect(snapshot.builder?.version).toBe(2);
    for (const name of started.keys()) states.set(name, "succeeded");
    await evaluations.benchmarkResult("outer-2-builder-2");
    await evaluations.startReplay("meta-2-old", { ref: "current", from: "f", to: "t", budget: 30 });
    const current = JSON.parse(new TextDecoder().decode(await objects.get(`evaluations/runs/${await runOf("meta-2-old")}/configs.json`))) as Record<string, { version: number }>;
    expect(current.builder?.version).toBe(1);
  });

  it("takes satisfaction from the scorer and only the cost from the run", async () => {
    const { started, states, objects, evaluations, runOf } = setup();
    await evaluations.startBenchmark("outer-1-builder-baseline", { role: "builder" });
    // 信頼する側の評価どうしも同時には流さない。今の版を流し終えてから新しい版を流す。
    await expect(evaluations.startBenchmark("outer-1-builder-2", { role: "builder", version: 2 })).rejects.toBeInstanceOf(EvaluationBusy);
    for (const name of started.keys()) states.set(name, "succeeded");
    await evaluations.benchmarkResult("outer-1-builder-baseline");
    await evaluations.startBenchmark("outer-1-builder-2", { role: "builder", version: 2, regressionPrefix: "holdout/regression/", against: "outer-1-builder-baseline" });
    const run = await runOf("outer-1-builder-2");
    expect(started.get(`formica-${run}-score`)?.args).toEqual(["score", "--run", run, "--kind", "benchmark", "--regression", "holdout/regression/", "--adopt", "outer", "--against", await runOf("outer-1-builder-baseline"), "--role", "builder", "--version", "2"]);
    expect(await evaluations.benchmarkResult("outer-1-builder-2")).toBeUndefined();
    states.set(`formica-${run}-run`, "succeeded");
    states.set(`formica-${run}-score`, "succeeded");
    await objects.put(`evaluations/scores/${run}/report.json`, JSON.stringify({ cost: 4, mains: [], satisfaction: 1 }));
    await objects.put(`evaluations/scores/${run}/score.json`, JSON.stringify({ satisfaction: 0.5, tasks: 2, regression: { passed: 1, total: 1 } }));
    expect(await evaluations.benchmarkResult("outer-1-builder-2")).toEqual({ satisfaction: 0.5, cost: 4, regression: { passed: 1, total: 1 } });
    // 終わった Job が ttlSecondsAfterFinished で消えたあとも、結果は置き場から読める。
    states.set(`formica-${run}-run`, "gone");
    states.set(`formica-${run}-score`, "gone");
    expect(await evaluations.benchmarkResult("outer-1-builder-2")).toEqual({ satisfaction: 0.5, cost: 4, regression: { passed: 1, total: 1 } });
    states.set(`formica-${run}-score`, "failed");
    expect(await evaluations.benchmarkResult("outer-1-builder-2")).toBe("failed");
  });
});

describe("evaluation ids", () => {
  it("never give two long ids the same run, even when they share a long prefix", () => {
    const a = JobEvaluations.idBase("outer-1764000000000-builder-1001");
    const b = JobEvaluations.idBase("outer-1764000000000-builder-1002");
    expect(a).not.toBe(b);
    expect(`${a}-12345678`.length).toBeLessThanOrEqual(40);
  });
});

describe("jobManifest", () => {
  it("gives every job the same fixed settings, secret and scratch space, and nothing the caller chose", () => {
    const pod = jobManifest("formica-x-run", { image: "i", args: ["benchmark"], serviceAccountName: "formica-evaluation-runner" }).spec!.template.spec!;
    expect(pod.serviceAccountName).toBe("formica-evaluation-runner");
    expect(pod.containers[0]!.env).toBeUndefined();
    expect(pod.containers[0]!.envFrom).toEqual([{ configMapRef: { name: "formica-evaluation" } }]);
    expect(pod.volumes!.map((v) => Object.keys(v).filter((k) => k !== "name")[0])).toEqual(["configMap", "secret", "emptyDir"]);
    expect(pod.containers[0]!.securityContext).toMatchObject({ readOnlyRootFilesystem: true, allowPrivilegeEscalation: false });
    // 流す Job は、今の版でも候補でも、採点する Job の judge と QA の記録を読めない利用者でつなぐ。
    expect(pod.volumes![1]!.secret!.secretName).toBe("formica-database-candidate");
    const scorer = jobManifest("formica-x-score", { image: "i", args: ["score", "--run", "x", "--kind", "benchmark"], serviceAccountName: "formica-evaluation-scorer" }).spec!.template.spec!;
    expect(scorer.volumes![1]!.secret!.secretName).toBe("formica-database");
    const candidate = jobManifest("formica-x-run", { image: "i", args: ["candidate", "--bundle", "b", "--sha", "s", "--", "replay"], serviceAccountName: "formica-evaluation-runner" }).spec!.template.spec!;
    expect(candidate.volumes![1]!.secret!.secretName).toBe("formica-database-candidate");
  });
});

describe("the job the operator test feeds to the admission policy", () => {
  it("is exactly what KubeJobRunner creates, so the policy is tested against the real shape", () => {
    const fixture = JSON.parse(readFileSync(new URL("../../../operator/test/fixtures/evaluation-job.json", import.meta.url), "utf8")) as unknown;
    const job = jobManifest("formica-x-score", {
      image: "000000000000.dkr.ecr.ap-northeast-1.amazonaws.com/formica/fixed/evaluator:2026-11-24",
      args: ["score", "--run", "x", "--kind", "benchmark"],
      serviceAccountName: "formica-evaluation-scorer",
    });
    expect(JSON.parse(JSON.stringify(job))).toEqual(fixture);
  });

  it("lets the scorer see anything planted in an evaluation's place before it starts", async () => {
    const objects = new MemoryObjectStore();
    const run = new PrefixedObjectStore(objects, "evaluations/runs/outer-1-abcd/");
    await run.put("configs.json", "{}");
    expect(await plantedIn(run)).toEqual([]);
    await run.put("report.json", "{}");
    expect(await plantedIn(run)).toEqual(["report.json"]);
  });

  it("gives a candidate's replay the configurations the replay it is compared against ran with", async () => {
    const { started, states, objects, evaluations, runOf } = setup();
    await evaluations.startReplay("meta-7-old", { ref: "current", from: "f", to: "t", budget: 30 });
    for (const name of started.keys()) states.set(name, "succeeded");
    await evaluations.replayResult("meta-7-old");
    const oldRun = await runOf("meta-7-old");
    const old = new TextDecoder().decode(await objects.get(configsKey(oldRun)));
    // 新旧の間に今の版の設定が変わっても、候補は今の版の再生と同じ設定で流す。採点が済んで流す Job の置き場が消えていても読む。
    await objects.put(configsKey(oldRun), old.replace("one", "pinned"));
    await clearRun(new PrefixedObjectStore(objects, `evaluations/runs/${oldRun}/`));
    expect(await objects.list(`evaluations/runs/${oldRun}/`)).toEqual([]);
    const candidate = { sha: "a".repeat(40), bundleKey: "bundles/meta/a.bundle", base: "b".repeat(40), against: "meta-7-old" };
    await evaluations.startReplay("meta-7-new", { candidate, from: "f", to: "t", budget: 30 });
    expect(new TextDecoder().decode(await objects.get(`evaluations/runs/${await runOf("meta-7-new")}/configs.json`))).toContain("pinned");
  });

  it("refuses to replay a candidate when the replay it is compared against left no copy of its configurations", async () => {
    const { started, states, objects, evaluations, runOf } = setup();
    await evaluations.startReplay("meta-8-old", { ref: "current", from: "f", to: "t", budget: 30 });
    for (const name of started.keys()) states.set(name, "succeeded");
    await evaluations.replayResult("meta-8-old");
    // 比べる再生は始まったのに、設定の写しが無い。
    await objects.remove(configsKey(await runOf("meta-8-old")));
    const candidate = { sha: "a".repeat(40), bundleKey: "bundles/meta/a.bundle", base: "b".repeat(40), against: "meta-8-old" };
    await expect(evaluations.startReplay("meta-8-new", { candidate, from: "f", to: "t", budget: 30 })).rejects.toThrow(/left no copy of its configs/);
  });
});


describe("the scorer's arguments", () => {
  it("take only the shapes the evaluation jobs' admission policy accepts, which the operator's envtest also creates", async () => {
    // 採点する Job の引数は、deploy/jobs/evaluation.yaml の admission policy が形を固めている。JobEvaluations が作る形をすべて
    // 並べ、operator の envtest がその一つずつを policy に通す。引数を足すときは両方が落ちて気づける。
    const shapes: string[][] = [];
    const sha = "a".repeat(40);
    const base = "b".repeat(40);
    const runs: [string, (e: JobEvaluations) => Promise<void>][] = [
      ["outer-1-builder-baseline", (e) => e.startBenchmark("outer-1-builder-baseline", { role: "builder" })],
      ["outer-2-builder-baseline", (e) => e.startBenchmark("outer-2-builder-baseline", { role: "builder", regressionPrefix: "holdout/regression/" })],
      ["outer-3-builder-2", (e) => e.startBenchmark("outer-3-builder-2", { role: "builder", version: 2, against: "outer-3-builder-2" })],
      ["outer-4-builder-2", (e) => e.startBenchmark("outer-4-builder-2", { role: "builder", version: 2, against: "outer-4-builder-2", regressionPrefix: "holdout/regression/" })],
      ["meta-5-old", (e) => e.startReplay("meta-5-old", { ref: "current", from: "2026-11-17T00:00:00.000Z", to: "2026-11-24T00:00:00.000Z", budget: 30 })],
      ["meta-6-old", (e) => e.startReplay("meta-6-old", { ref: "current", source: { sha: base, bundleKey: `bases/meta/${base}.bundle` }, from: "2026-11-17T00:00:00.000Z", to: "2026-11-24T00:00:00.000Z", budget: 30 })],
      ["meta-7-new", (e) => e.startReplay("meta-7-new", { candidate: { sha, bundleKey: `bundles/meta/${sha}.bundle`, base, against: "meta-7-new" }, from: "2026-11-17T00:00:00.000Z", to: "2026-11-24T00:00:00.000Z", budget: 30 })],
    ];
    for (const [id, start] of runs) {
      const { started, evaluations, runOf } = setup();
      await start(evaluations);
      const run = await runOf(id);
      // 乱数の部分は決まった値に替えて、fixture と比べられるようにする。
      shapes.push(started.get(`formica-${run}-score`)!.args.map((a) => a.replace(/-[0-9a-f]{8}-[0-9a-f]{8}$/, "-00000000-00000000")));
    }
    const fixture = JSON.parse(readFileSync(new URL("../../../operator/test/fixtures/scorer-args.json", import.meta.url), "utf8")) as string[][];
    expect(shapes).toEqual(fixture);
  });
});

describe("budgetArg", () => {
  it("writes the budget in the shape the evaluation Job's admission policy accepts", async () => {
    const { readFileSync } = await import("node:fs");
    const policy = readFileSync(new URL("../../../deploy/jobs/evaluation.yaml", import.meta.url), "utf8");
    const shapes = [...policy.matchAll(/'--budget' && variables\.pod\.containers\[0\]\.args\[\d+\]\.matches\('([^']+)'\)/g)].map((m) => new RegExp(m[1]!.replace(/\\\\/g, "\\")));
    expect(shapes.length).toBeGreaterThan(0);
    for (const budget of [30, 0.5, 12.3456789, 0.000001, 5e-6, 999_999_999.5]) {
      const arg = budgetArg(budget);
      for (const shape of shapes) expect(shape.test(arg), `${budget} -> ${arg}`).toBe(true);
    }
    expect(budgetArg(30)).toBe("30");
    expect(budgetArg(12.3456789)).toBe("12.345679");
    expect(() => budgetArg(5e-7)).toThrow(/budget/);
    expect(() => budgetArg(1e9)).toThrow(/budget/);
    // 1e9 のすぐ下でも、六桁に丸めて十桁になる値は断る。
    expect(() => budgetArg(999_999_999.9999996)).toThrow(/budget/);
    expect(() => budgetArg(Number.NaN)).toThrow(/budget/);
  });
});
