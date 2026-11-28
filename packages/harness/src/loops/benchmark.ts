import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { MemoryObjectStore, textOf, type ConfigRegistry, type ConfigVersion, type FixedLayerRules, type FormicaEvent, type ObjectStore, type Role } from "@formica/core";
import type { TrustPolicy } from "@formica/policy";
import type { SandboxProvider } from "@formica/sandbox";
import type { Pool } from "pg";
import { MockFactory } from "./mock-factory.ts";
import { runScorer, type RunnerReport, type Score, type ScoreOptions } from "./scorer.ts";

/** 固定層のベンチマークの一件。リポジトリの雛形、人が立てる Issue、固定の scenario を持つ。 */
export interface BenchmarkCase {
  readonly repo: string;
  /** 固定層の中の、リポジトリの雛形の置き場。 */
  readonly fixture: string;
  readonly issue: { readonly title: string; readonly body: string; readonly user: string };
  /** 固定層の中の、この case の scenario と step definition の置き場。 */
  readonly scenarios: string;
}

export interface RunOptions {
  readonly pool: Pool;
  readonly schema: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly rules: () => FixedLayerRules;
  readonly policy: () => TrustPolicy;
  readonly fixed: ObjectStore;
  readonly sandboxes?: SandboxProvider;
  readonly rounds?: number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** 固定層のディレクトリをローカルに書き出す。mock-github のリポジトリの雛形にする。 */
async function materialize(fixed: ObjectStore, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "formica-fixture-"));
  for (const key of await fixed.list(prefix)) {
    const path = join(dir, key.slice(prefix.length));
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, (await fixed.get(key)) ?? new Uint8Array());
  }
  return dir;
}

/** 比べる版に固定した設定の置き場。ほかの役割は今有効な版のまま。 */
export function pinned(base: ConfigRegistry, role: Role, version: number | undefined): ConfigRegistry {
  return {
    active: async (r) => {
      if (r !== role || version === undefined) return base.active(r);
      return (await base.history(r, 1000)).find((v: ConfigVersion) => v.version === version);
    },
    propose: () => Promise.reject(new Error("benchmarks never add versions")),
    activate: () => Promise.reject(new Error("benchmarks never activate versions")),
    history: (r, limit) => base.history(r, limit),
  };
}

/**
 * 流す側の process で動かす役割。judge と QA は役割の会話だけをここで受け持ち、PR と Issue を見つけて作業を頼む。採点と scenario
 * を書く作業の session は、固定層のイメージで動く採点の process が受け持つ。
 */
export const RUNNER_ROLES: readonly Role[] = ["triage", "pm", "planner", "builder", "judge", "qa"];
export const RUNNER_SCOPES = { judge: "colleague", qa: "colleague" } as const;

export interface RunnerOptions extends RunOptions {
  /** 採点する process と分け合う、この一回の作業ツリーと spec の置き場。 */
  readonly objects: ObjectStore;
  readonly configs?: ConfigRegistry;
}

/** merge されたあとの main を bundle にして、採点する process が回帰 scenario を流せるように置く。 */
async function mains(factory: MockFactory, cases: readonly BenchmarkCase[]): Promise<RunnerReport["mains"]> {
  const out: { repo: string; sha: string; bundleKey: string }[] = [];
  for (const repo of new Set(cases.map((c) => c.repo))) {
    const bundle = factory.github.bundle(repo, "main");
    const bundleKey = `mains/${repo}/${bundle.sha}.bundle`;
    await factory.objects.put(bundleKey, bundle.bytes);
    out.push({ repo, sha: bundle.sha, bundleKey });
  }
  return out;
}

/**
 * ベンチマークを流す。固定層の case ごとに Issue を立て、judge と QA のほかの formica を mock の上で動かし、使ったお金を測る。
 * 採点はしない。judge と QA は採点する process が同じ schema の上で受け持ち、satisfaction もそちらが数える。
 */
export async function runBenchmark(options: RunnerOptions): Promise<RunnerReport> {
  const cases = JSON.parse(textOf(await options.fixed.get("benchmark/cases.json")) ?? "[]") as BenchmarkCase[];
  const repos = await Promise.all(cases.map(async (c) => ({ name: c.repo, dir: await materialize(options.fixed, `${c.fixture}/`) })));
  const factory = await MockFactory.start({ ...options, repos, roles: RUNNER_ROLES, scopes: RUNNER_SCOPES });
  try {
    // 採点する process は、case の順に 1 から振られる Issue の番号を自分で数えるので、ここでも同じ順に立てる。
    for (const c of cases) await factory.openIssue(c.repo, c.issue);
    // 固定層のベンチマークの予算で止める。新旧の版を同じ予算で流すので、どちらも予算の中で終えた分だけが点になる。
    await factory.run(options.rounds ?? 3000, cases.length, 200, options.rules().budgets.benchmark.maxCostUsd);
    const { cost } = await factory.results();
    return { cost, mains: await mains(factory, cases) };
  } finally {
    await factory.close();
    for (const repo of repos) await rm(repo.dir, { recursive: true, force: true });
  }
}

/**
 * 記録したイベントの流れを、この formica に流し直す。予算は呼び手が決め、新旧で同じ値を使う。
 * 製品のリポジトリは固定層のベンチマークの雛形から作り、本文は本番の置き場から写す。採点は採点する process がする。
 */
export async function runReplay(options: RunnerOptions & { readonly events: AsyncIterable<FormicaEvent>; readonly budget: number; readonly eventBodies: ObjectStore }): Promise<RunnerReport> {
  const cases = JSON.parse(textOf(await options.fixed.get("benchmark/cases.json")) ?? "[]") as BenchmarkCase[];
  const repos = await Promise.all(cases.map(async (c) => ({ name: c.repo, dir: await materialize(options.fixed, `${c.fixture}/`) })));
  const rules = options.rules();
  // 同じ予算の中で比べるので、一件の task の予算も全体の予算を超えないようにする。
  const budgeted = (): FixedLayerRules => ({ ...rules, budgets: { ...rules.budgets, task: { ...rules.budgets.task, maxCostUsd: Math.min(rules.budgets.task.maxCostUsd, options.budget) } } });
  const factory = await MockFactory.start({ ...options, rules: budgeted, repos, eventBodies: options.eventBodies, roles: RUNNER_ROLES, scopes: RUNNER_SCOPES });
  try {
    let events = 0;
    for await (const event of options.events) {
      await factory.inject(event);
      events++;
    }
    await factory.run(options.rounds ?? 3000, undefined, 200, options.budget);
    const { cost } = await factory.results();
    return { cost, events, budget: options.budget, mains: await mains(factory, cases) };
  } finally {
    await factory.close();
    for (const repo of repos) await rm(repo.dir, { recursive: true, force: true });
  }
}

/**
 * 流す側と採点する側を、同じ process の中で並べて動かす。手元と通しのテストで使う。本番では二つは権限の違う別の Job になる。
 */
export async function evaluateLocally<R extends RunnerReport>(
  run: (objects: ObjectStore) => Promise<R>,
  score: Omit<ScoreOptions, "report" | "objects" | "holdout" | "verdicts">,
): Promise<{ report: R; score: Score }> {
  const objects = new MemoryObjectStore();
  let report: R | undefined;
  let failed: unknown;
  const running = run(objects).then(
    (r) => (report = r),
    (error: unknown) => (failed = error),
  );
  const scored = runScorer({
    ...score,
    objects,
    holdout: new MemoryObjectStore(),
    verdicts: new MemoryObjectStore(),
    report: () => {
      if (failed !== undefined) return Promise.reject(failed instanceof Error ? failed : new Error("the run failed"));
      return Promise.resolve(report);
    },
  });
  await running;
  return { report: report!, score: await scored };
}
