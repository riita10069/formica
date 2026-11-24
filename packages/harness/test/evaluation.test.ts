import { readFileSync } from "node:fs";
import { MemoryObjectStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { JobEvaluations } from "../src/loops/evaluation.ts";
import { jobManifest, type JobSpec, type JobState } from "../src/loops/jobs.ts";

function setup() {
  const started = new Map<string, JobSpec>();
  const states = new Map<string, JobState>();
  const objects = new MemoryObjectStore();
  const evaluations = new JobEvaluations({
    jobs: { start: (name, spec) => (started.set(name, spec), Promise.resolve()), state: (name) => Promise.resolve(states.get(name) ?? "running") },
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
  return { started, states, objects, evaluations };
}

describe("JobEvaluations", () => {
  it("runs the formica under test and the fixed scorer as two jobs with different identities", async () => {
    const { started, evaluations } = setup();
    await evaluations.startReplay("meta-1-new", { candidate: { sha: "a".repeat(40), bundleKey: "bundles/meta/a.bundle", base: "b".repeat(40), against: "meta-1-old" }, from: "f", to: "t", budget: 30 });
    const run = started.get("formica-meta-1-new-run")!;
    const score = started.get("formica-meta-1-new-score")!;
    expect(run).toMatchObject({ image: "registry/formica/harness:main", serviceAccountName: "formica-evaluation-runner" });
    expect(run.args.slice(0, 6)).toEqual(["candidate", "--bundle", "bundles/meta/a.bundle", "--sha", "a".repeat(40), "--"]);
    expect(run.args).toContain("replay");
    expect(score).toEqual({ image: "registry/formica/fixed/evaluator:v1", serviceAccountName: "formica-evaluation-scorer", args: ["score", "--run", "meta-1-new", "--kind", "replay", "--from", "f", "--to", "t", "--adopt", "meta", "--against", "meta-1-old", "--bundle", "bundles/meta/a.bundle", "--sha", "a".repeat(40), "--base", "b".repeat(40), "--budget", "30"],
    });
  });

  it("copies the configurations the run compares, so the run never reads the production database", async () => {
    const { objects, evaluations } = setup();
    await evaluations.startBenchmark("outer-2-builder-2", { role: "builder", version: 2 });
    const snapshot = JSON.parse(new TextDecoder().decode(await objects.get("evaluations/runs/outer-2-builder-2/configs.json"))) as Record<string, { version: number }>;
    expect(snapshot.builder?.version).toBe(2);
    await evaluations.startReplay("meta-2-old", { ref: "current", from: "f", to: "t", budget: 30 });
    const current = JSON.parse(new TextDecoder().decode(await objects.get("evaluations/runs/meta-2-old/configs.json"))) as Record<string, { version: number }>;
    expect(current.builder?.version).toBe(1);
  });

  it("takes satisfaction from the scorer and only the cost from the run", async () => {
    const { started, states, objects, evaluations } = setup();
    await evaluations.startBenchmark("outer-1-builder-2", { role: "builder", version: 2, regressionPrefix: "holdout/regression/1/", against: "outer-1-builder-baseline" });
    expect(started.get("formica-outer-1-builder-2-score")?.args).toEqual(["score", "--run", "outer-1-builder-2", "--kind", "benchmark", "--regression", "holdout/regression/1/", "--adopt", "outer", "--against", "outer-1-builder-baseline", "--role", "builder", "--version", "2"]);
    expect(await evaluations.benchmarkResult("outer-1-builder-2")).toBeUndefined();
    states.set("formica-outer-1-builder-2-run", "succeeded");
    states.set("formica-outer-1-builder-2-score", "succeeded");
    await objects.put("evaluations/runs/outer-1-builder-2/report.json", JSON.stringify({ cost: 4, mains: [], satisfaction: 1 }));
    await objects.put("evaluations/scores/outer-1-builder-2/score.json", JSON.stringify({ satisfaction: 0.5, tasks: 2, regression: { passed: 1, total: 1 } }));
    expect(await evaluations.benchmarkResult("outer-1-builder-2")).toEqual({ satisfaction: 0.5, cost: 4, regression: { passed: 1, total: 1 } });
    // 終わった Job が ttlSecondsAfterFinished で消えたあとも、結果は置き場から読める。
    states.set("formica-outer-1-builder-2-run", "gone");
    states.set("formica-outer-1-builder-2-score", "gone");
    expect(await evaluations.benchmarkResult("outer-1-builder-2")).toEqual({ satisfaction: 0.5, cost: 4, regression: { passed: 1, total: 1 } });
    states.set("formica-outer-1-builder-2-score", "failed");
    expect(await evaluations.benchmarkResult("outer-1-builder-2")).toBe("failed");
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
});
