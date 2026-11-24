import type { ObjectStore, Role } from "@formica/core";
import { textOf } from "@formica/core";
import type { JobRunner, JobState } from "./jobs.ts";
import type { RunnerReport, Score } from "./scorer.ts";

export interface BenchmarkResult {
  readonly satisfaction: number;
  readonly cost: number;
  readonly regression: { readonly passed: number; readonly total: number };
}

export interface ReplayResult {
  readonly satisfaction: number;
  readonly cost: number;
  readonly budget: number;
  readonly events: number;
}

/** 再生する formica。今の main か、Meta が提案した commit。 */
export type ReplayTarget = { readonly ref: "current" } | { readonly candidate: { readonly sha: string; readonly bundleKey: string } };

/**
 * ベンチマークと再生。どちらも始めてから結果が出るまで長いので、start と result に分け、待つ側の task は間を眠って過ごす。
 * result は終わっていなければ undefined を返す。
 */
export interface Evaluations {
  startBenchmark(id: string, variant: { readonly role: Role; readonly version?: number; readonly regressionPrefix?: string }): Promise<void>;
  benchmarkResult(id: string): Promise<BenchmarkResult | "failed" | undefined>;
  startReplay(id: string, variant: ReplayTarget & { readonly from: string; readonly to: string; readonly budget: number }): Promise<void>;
  replayResult(id: string): Promise<ReplayResult | "failed" | undefined>;
}

export interface JobEvaluationsOptions {
  readonly jobs: JobRunner;
  readonly objects: ObjectStore;
  /** 流す側のイメージ。今の main の harness。 */
  readonly runnerImage: string;
  /** 採点する側のイメージ。固定層に属し、Terraform の apply role だけが置ける。 */
  readonly scorerImage: string;
  readonly runnerServiceAccount: string;
  readonly scorerServiceAccount: string;
}

/**
 * Job で流す Evaluations。一回の評価は、流す側と採点する側の二つの Job で、同じ id から同じ schema と置き場を決める。
 * 流す側は holdout を読めない ServiceAccount で、judge と QA を持たない formica を mock の上で動かす。
 * 採点する側は固定層のイメージで holdout を読める ServiceAccount で動き、judge と QA を受け持って点を数える。
 */
export class JobEvaluations implements Evaluations {
  readonly #options: JobEvaluationsOptions;

  constructor(options: JobEvaluationsOptions) {
    this.#options = options;
  }

  /** Job の名前に使える、短い小文字の id にそろえる。 */
  static runId(id: string): string {
    return id.toLowerCase().replace(/[^a-z0-9-]+/g, "-").slice(0, 40).replace(/-+$/, "");
  }

  static jobName(id: string, side: "run" | "score"): string {
    return `formica-${JobEvaluations.runId(id)}-${side}`;
  }

  async startBenchmark(id: string, variant: { role: Role; version?: number; regressionPrefix?: string }): Promise<void> {
    const run = JobEvaluations.runId(id);
    await this.#start(id, ["benchmark", "--run", run, "--role", variant.role, ...(variant.version === undefined ? [] : ["--version", String(variant.version)])], [
      "score",
      "--run",
      run,
      "--kind",
      "benchmark",
      ...(variant.regressionPrefix === undefined ? [] : ["--regression", variant.regressionPrefix]),
    ]);
  }

  async benchmarkResult(id: string): Promise<BenchmarkResult | "failed" | undefined> {
    const done = await this.#done(id);
    if (done === undefined || done === "failed") return done;
    return { satisfaction: done.score.satisfaction, cost: done.report.cost, regression: done.score.regression };
  }

  async startReplay(id: string, variant: ReplayTarget & { from: string; to: string; budget: number }): Promise<void> {
    const run = JobEvaluations.runId(id);
    const replay = ["replay", "--run", run, "--from", variant.from, "--to", variant.to, "--budget", String(variant.budget)];
    // 提案した commit は、今のイメージの依存を借りて、ソースだけを commit のものに替えて流す。
    const runner = "candidate" in variant ? ["candidate", "--bundle", variant.candidate.bundleKey, "--sha", variant.candidate.sha, "--", ...replay] : replay;
    await this.#start(id, runner, ["score", "--run", run, "--kind", "replay", "--from", variant.from, "--to", variant.to]);
  }

  async replayResult(id: string): Promise<ReplayResult | "failed" | undefined> {
    const done = await this.#done(id);
    if (done === undefined || done === "failed") return done;
    return { satisfaction: done.score.satisfaction, cost: done.report.cost, budget: done.report.budget ?? 0, events: done.report.events ?? 0 };
  }

  async #start(id: string, runner: readonly string[], scorer: readonly string[]): Promise<void> {
    await this.#options.jobs.start(JobEvaluations.jobName(id, "score"), { image: this.#options.scorerImage, serviceAccountName: this.#options.scorerServiceAccount, args: scorer });
    await this.#options.jobs.start(JobEvaluations.jobName(id, "run"), { image: this.#options.runnerImage, serviceAccountName: this.#options.runnerServiceAccount, args: runner });
  }

  async #done(id: string): Promise<{ report: RunnerReport; score: Score } | "failed" | undefined> {
    const states: JobState[] = [await this.#options.jobs.state(JobEvaluations.jobName(id, "run")), await this.#options.jobs.state(JobEvaluations.jobName(id, "score"))];
    if (states.includes("failed")) return "failed";
    if (states.includes("running")) return undefined;
    const run = JobEvaluations.runId(id);
    const report = textOf(await this.#options.objects.get(`evaluations/runs/${run}/report.json`));
    const score = textOf(await this.#options.objects.get(`evaluations/scores/${run}/score.json`));
    if (report === undefined || score === undefined) return "failed";
    return { report: JSON.parse(report) as RunnerReport, score: JSON.parse(score) as Score };
  }
}
