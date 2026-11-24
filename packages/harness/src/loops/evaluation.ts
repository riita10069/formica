import type { ObjectStore, Role } from "@formica/core";
import { textOf } from "@formica/core";
import type { JobRunner } from "./jobs.ts";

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

/**
 * ベンチマークと再生。どちらも始めてから結果が出るまで長いので、start と result に分け、待つ側の task は間を眠って過ごす。
 * result は終わっていなければ undefined を返す。
 */
export interface Evaluations {
  startBenchmark(id: string, variant: { readonly role: Role; readonly version?: number; readonly regressionPrefix?: string }): Promise<void>;
  benchmarkResult(id: string): Promise<BenchmarkResult | "failed" | undefined>;
  startReplay(id: string, variant: { readonly ref: string; readonly from: string; readonly to: string; readonly budget: number }): Promise<void>;
  replayResult(id: string): Promise<ReplayResult | "failed" | undefined>;
}

/**
 * Job で流す Evaluations。ベンチマークは固定層の spec と scenario を、指定した設定の版の formica に mock の上で流し、
 * 再生は archive のイベントを指定した commit の formica に流す。結果は Job がオブジェクトストアに書く。
 */
export class JobEvaluations implements Evaluations {
  readonly #jobs: JobRunner;
  readonly #objects: ObjectStore;
  readonly #image: (ref: string) => string;
  readonly #serviceAccount: string;

  constructor(options: { readonly jobs: JobRunner; readonly objects: ObjectStore; readonly image: (ref: string) => string; readonly serviceAccount: string }) {
    this.#jobs = options.jobs;
    this.#objects = options.objects;
    this.#image = options.image;
    this.#serviceAccount = options.serviceAccount;
  }

  static jobName(id: string): string {
    return `formica-${id.toLowerCase().replace(/[^a-z0-9-]+/g, "-")}`.slice(0, 63).replace(/-+$/, "");
  }

  async startBenchmark(id: string, variant: { role: Role; version?: number; regressionPrefix?: string }): Promise<void> {
    await this.#jobs.start(JobEvaluations.jobName(id), {
      image: this.#image("current"),
      serviceAccountName: this.#serviceAccount,
      args: [
        "benchmark",
        "--out",
        `evaluations/${id}.json`,
        "--role",
        variant.role,
        ...(variant.version === undefined ? [] : ["--version", String(variant.version)]),
        ...(variant.regressionPrefix === undefined ? [] : ["--regression", variant.regressionPrefix]),
      ],
    });
  }

  async benchmarkResult(id: string): Promise<BenchmarkResult | "failed" | undefined> {
    return this.#result<BenchmarkResult>(id);
  }

  async startReplay(id: string, variant: { ref: string; from: string; to: string; budget: number }): Promise<void> {
    await this.#jobs.start(JobEvaluations.jobName(id), {
      image: this.#image(variant.ref),
      serviceAccountName: this.#serviceAccount,
      args: ["replay", "--out", `evaluations/${id}.json`, "--from", variant.from, "--to", variant.to, "--budget", String(variant.budget)],
    });
  }

  async replayResult(id: string): Promise<ReplayResult | "failed" | undefined> {
    return this.#result<ReplayResult>(id);
  }

  async #result<T>(id: string): Promise<T | "failed" | undefined> {
    const state = await this.#jobs.state(JobEvaluations.jobName(id));
    if (state === "failed") return "failed";
    if (state === "running") return undefined;
    const text = textOf(await this.#objects.get(`evaluations/${id}.json`));
    return text === undefined ? "failed" : (JSON.parse(text) as T);
  }
}
