import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { parseRigManifest, textOf, type ConfigRegistry, type ConfigVersion, type FixedLayerRules, type FormicaEvent, type ObjectStore, type Role } from "@formica/core";
import type { TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider, restoreWorktree, SandboxRouter, type SandboxProvider } from "@formica/sandbox";
import type { Pool } from "pg";
import { sh } from "../checks.ts";
import { loadScenarios, runDefinedSteps } from "../roles/judge.ts";
import type { BenchmarkResult, ReplayResult } from "./evaluation.ts";
import { MockFactory } from "./mock-factory.ts";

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
 * ベンチマークを流す。固定層の case ごとに Issue を立て、formica 全体を mock の上で動かし、judge の satisfaction の平均と
 * 使ったお金を測る。回帰 scenario は、merge されたあとの main を judge と同じやり方で確かめる。
 */
export async function runBenchmark(
  options: RunOptions & { readonly configs: ConfigRegistry; readonly holdout: ObjectStore; readonly regressionPrefix?: string },
): Promise<BenchmarkResult> {
  const cases = JSON.parse(textOf(await options.fixed.get("benchmark/cases.json")) ?? "[]") as BenchmarkCase[];
  const repos = await Promise.all(cases.map(async (c) => ({ name: c.repo, dir: await materialize(options.fixed, `${c.fixture}/`) })));
  const factory = await MockFactory.start({ ...options, repos, configs: options.configs });
  try {
    for (const c of cases) {
      const number = await factory.openIssue(c.repo, c.issue);
      // 固定の scenario を、その task の holdout の置き場に先に置く。QA が足すものとは別に、毎回同じ基準で採点する。
      for (const key of await options.fixed.list(`${c.scenarios}/`)) {
        await factory.holdout.put(`holdout/tasks/${c.repo}#${number}/fixed-${key.slice(c.scenarios.length + 1)}`, (await options.fixed.get(key)) ?? "");
      }
    }
    await factory.run(options.rounds ?? 3000, cases.length);
    const { tasks, cost } = await factory.results();
    const satisfaction = cases.length === 0 ? 0 : tasks.reduce((sum, t) => sum + t.satisfaction, 0) / cases.length;
    const regression = options.regressionPrefix === undefined ? { passed: 0, total: 0 } : await checkRegressions(factory, cases, options, options.regressionPrefix);
    return { satisfaction, cost, regression };
  } finally {
    await factory.close();
    for (const repo of repos) await rm(repo.dir, { recursive: true, force: true });
  }
}

/** merge されたあとの main に、回帰 scenario を judge と同じやり方で流す。 */
async function checkRegressions(factory: MockFactory, cases: readonly BenchmarkCase[], options: RunOptions & { readonly holdout: ObjectStore }, prefix: string) {
  const { scenarios, steps } = await loadScenarios(options.holdout, prefix);
  if (scenarios.length === 0) return { passed: 0, total: 0 };
  const router = new SandboxRouter({ provider: options.sandboxes ?? new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
  let passed = 0;
  try {
    for (const c of cases) {
      const rig = parseRigManifest(JSON.parse(textOf(await options.fixed.get(`rigs/${c.repo.replace("/", "__")}.json`)) ?? "{}"));
      const { env } = await router.heavy(`regression-${c.repo}`);
      // merge されたあとの main を bundle にして sandbox に戻す。製品のファイルの中身は知らずに扱う。
      const bundle = factory.github.bundle(c.repo, "main");
      const key = `regression/${c.repo}/main.bundle`;
      await factory.objects.put(key, bundle.bytes);
      await restoreWorktree(env, factory.objects, { sha: bundle.sha, bundleKey: key }, env.cwd, BACKGROUND_CONTEXT);
      for (const command of rig.setup) await sh(env, command, BACKGROUND_CONTEXT);
      const outcomes = await runDefinedSteps(env, rig, scenarios, steps, BACKGROUND_CONTEXT);
      passed += outcomes.filter((o) => o.result === "passed").length;
    }
  } finally {
    await router.close(BACKGROUND_CONTEXT);
  }
  return { passed, total: scenarios.length * cases.length };
}

/**
 * 記録したイベントの流れを、この formica に流し直す。予算は呼び手が決め、新旧で同じ値を使う。
 * 製品のリポジトリは固定層のベンチマークの雛形から作り、本文は本番の置き場から写す。
 */
export async function runReplay(options: RunOptions & { readonly events: AsyncIterable<FormicaEvent>; readonly budget: number; readonly eventBodies: ObjectStore; readonly configs?: ConfigRegistry }): Promise<ReplayResult> {
  const cases = JSON.parse(textOf(await options.fixed.get("benchmark/cases.json")) ?? "[]") as BenchmarkCase[];
  const repos = await Promise.all(cases.map(async (c) => ({ name: c.repo, dir: await materialize(options.fixed, `${c.fixture}/`) })));
  const rules = options.rules();
  // 同じ予算の中で比べるので、一件の task の予算も全体の予算を超えないようにする。
  const budgeted = (): FixedLayerRules => ({ ...rules, budgets: { ...rules.budgets, task: { ...rules.budgets.task, maxCostUsd: Math.min(rules.budgets.task.maxCostUsd, options.budget) } } });
  const factory = await MockFactory.start({ ...options, rules: budgeted, repos, eventBodies: options.eventBodies, ...(options.configs === undefined ? {} : { configs: options.configs }) });
  try {
    let events = 0;
    for await (const event of options.events) {
      await factory.inject(event);
      events++;
    }
    await factory.run(options.rounds ?? 3000);
    const { tasks, cost } = await factory.results();
    const satisfaction = tasks.length === 0 ? 0 : tasks.reduce((sum, t) => sum + t.satisfaction, 0) / tasks.length;
    return { satisfaction, cost, budget: options.budget, events };
  } finally {
    await factory.close();
    for (const repo of repos) await rm(repo.dir, { recursive: true, force: true });
  }
}
