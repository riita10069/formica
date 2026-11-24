import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { parseRigManifest, textOf, type FixedLayerRules, type ObjectStore } from "@formica/core";
import type { TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider, restoreWorktree, SandboxRouter, type SandboxProvider } from "@formica/sandbox";
import type { Pool } from "pg";
import { sh } from "../checks.ts";
import { loadScenarios, runDefinedSteps } from "../roles/judge.ts";
import { startFormica } from "../runtime.ts";
import type { BenchmarkCase } from "./benchmark.ts";

/** formica を流した側が、終わったときに書く報告。採点には使わず、使ったお金と、merge されたあとの main の置き場だけを伝える。 */
export interface RunnerReport {
  readonly cost: number;
  readonly events?: number;
  readonly budget?: number;
  readonly mains: readonly { readonly repo: string; readonly sha: string; readonly bundleKey: string }[];
}

/** 採点の結果。固定層のイメージで動く judge の判定だけから出す。 */
export interface Score {
  readonly satisfaction: number;
  readonly tasks: number;
  readonly regression: { readonly passed: number; readonly total: number };
}

export interface ScoreOptions {
  readonly pool: Pool;
  readonly schema: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly rules: () => FixedLayerRules;
  readonly policy: () => TrustPolicy;
  readonly fixed: ObjectStore;
  /** formica を流す側と分け合う、この一回の作業ツリーと spec の置き場。 */
  readonly objects: ObjectStore;
  /** この一回の holdout。QA が scenario を足し、judge が読む。採点する process だけが書ける。 */
  readonly holdout: ObjectStore;
  /** judge の判定を残す置き場。採点する process だけが書ける。 */
  readonly verdicts: ObjectStore;
  readonly kind: "benchmark" | "replay";
  /** 回帰 scenario の置き場と前置き。Outer Loop のベンチマークで、merge されたあとの main を確かめる。 */
  readonly regression?: { readonly holdout: ObjectStore; readonly prefix: string };
  /** formica を流す側の報告。まだ終わっていなければ undefined。 */
  readonly report: () => Promise<RunnerReport | undefined>;
  readonly sandboxes?: SandboxProvider;
  readonly rounds?: number;
  readonly pollMs?: number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** ベンチマークの case ごとの Issue の番号。流す側は case の順に Issue を立てるので、採点する側も同じ番号を自分で数える。 */
export function caseKeys(cases: readonly BenchmarkCase[]): string[] {
  const next = new Map<string, number>();
  return cases.map((c) => {
    const number = (next.get(c.repo) ?? 0) + 1;
    next.set(c.repo, number);
    return `${c.repo}#${number}`;
  });
}

/**
 * 評価の一回を採点する。judge と QA を、固定層のイメージのこの process で、流す側と同じ schema の上で動かす。
 * 流す側は judge と QA を持たず、holdout も読めない。satisfaction は流す側の記録ではなく、ここで動いた judge の判定から数えるので、
 * 評価される formica が自分の点を書き換えることはできない。
 */
export async function runScorer(options: ScoreOptions): Promise<Score> {
  const cases = JSON.parse(textOf(await options.fixed.get("benchmark/cases.json")) ?? "[]") as BenchmarkCase[];
  if (options.kind === "benchmark") {
    // 固定の scenario を、case の task の holdout の置き場に置く。QA が足すものとは別に、毎回同じ基準で採点する。
    const keys = caseKeys(cases);
    for (const [index, c] of cases.entries()) {
      for (const key of await options.fixed.list(`${c.scenarios}/`)) {
        await options.holdout.put(`holdout/tasks/${keys[index]}/fixed-${key.slice(c.scenarios.length + 1)}`, (await options.fixed.get(key)) ?? "");
      }
    }
  }
  const sandboxes = options.sandboxes ?? new LocalDaemonProvider();
  const formica = await startFormica({
    pool: options.pool,
    schema: options.schema,
    holder: "scorer",
    roles: ["judge", "qa"],
    models: options.models,
    model: options.model,
    rules: options.rules,
    policy: options.policy,
    objects: options.objects,
    holdout: options.holdout,
    verdicts: options.verdicts,
    fixed: options.fixed,
    sandboxes,
    sandboxPool: "node",
    idleGraceMs: 60_000,
    pollMs: options.pollMs ?? 10,
    ...(options.log === undefined ? {} : { log: options.log }),
  });
  let report: RunnerReport | undefined;
  try {
    for (let i = 0; i < (options.rounds ?? 100_000) && report === undefined; i++) {
      await formica.tick(BACKGROUND_CONTEXT);
      report = await options.report();
      if (report === undefined) await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 10));
    }
  } finally {
    await formica.stop();
  }
  if (report === undefined) throw new Error("the run did not finish");
  const verdicts = await judged(options.verdicts);
  // ベンチマークは固定の case の数で割る。再生は、この process の QA が scenario を書いた task の数で割る。
  const keys = options.kind === "benchmark" ? caseKeys(cases) : await scenarioKeys(options.holdout);
  const total = keys.reduce((sum, key) => sum + (verdicts.get(key) ?? 0), 0);
  const tasks = keys.length;
  const regression = options.regression === undefined ? { passed: 0, total: 0 } : await checkRegressions(options, cases, report, sandboxes);
  return { satisfaction: tasks === 0 ? 0 : total / tasks, tasks, regression };
}

/** judge が残した判定を task の key ごとにまとめ、最後の採点の satisfaction を返す。 */
async function judged(verdicts: ObjectStore): Promise<Map<string, number>> {
  const latest = new Map<string, { at: number; satisfaction: number }>();
  for (const name of await verdicts.list("")) {
    const record = JSON.parse(textOf(await verdicts.get(name)) ?? "{}") as { prefix?: string; satisfaction?: number; at?: number };
    const key = /^holdout\/tasks\/(.+)\/$/.exec(record.prefix ?? "")?.[1];
    if (key === undefined) continue;
    const at = Number(record.at ?? 0);
    const satisfaction = Math.min(1, Math.max(0, Number(record.satisfaction ?? 0) || 0));
    const seen = latest.get(key);
    if (seen === undefined || at >= seen.at) latest.set(key, { at, satisfaction });
  }
  return new Map([...latest].map(([key, v]) => [key, v.satisfaction]));
}

/** この一回の holdout に QA が scenario を書いた task の key。 */
async function scenarioKeys(holdout: ObjectStore): Promise<string[]> {
  const keys = new Set<string>();
  for (const name of await holdout.list("holdout/tasks/")) {
    const rest = name.slice("holdout/tasks/".length);
    const cut = rest.lastIndexOf("/");
    if (cut > 0) keys.add(rest.slice(0, cut));
  }
  return [...keys].sort();
}

/** merge されたあとの main に、回帰 scenario を judge と同じやり方で流す。 */
async function checkRegressions(options: ScoreOptions, cases: readonly BenchmarkCase[], report: RunnerReport, sandboxes: SandboxProvider) {
  const regression = options.regression!;
  const { scenarios, steps } = await loadScenarios(regression.holdout, regression.prefix);
  if (scenarios.length === 0) return { passed: 0, total: 0 };
  const router = new SandboxRouter({ provider: sandboxes, pool: "node", idleMs: 60_000 });
  let passed = 0;
  try {
    for (const c of cases) {
      const main = report.mains.find((m) => m.repo === c.repo);
      if (main === undefined) continue;
      const rig = parseRigManifest(JSON.parse(textOf(await options.fixed.get(`rigs/${c.repo.replace("/", "__")}.json`)) ?? "{}"));
      const { env } = await router.heavy(`regression-${c.repo}`);
      await restoreWorktree(env, options.objects, { sha: main.sha, bundleKey: main.bundleKey }, env.cwd, BACKGROUND_CONTEXT);
      for (const command of rig.setup) await sh(env, command, BACKGROUND_CONTEXT);
      const outcomes = await runDefinedSteps(env, rig, scenarios, steps, BACKGROUND_CONTEXT);
      passed += outcomes.filter((o) => o.result === "passed").length;
    }
  } finally {
    await router.close(BACKGROUND_CONTEXT);
  }
  return { passed, total: scenarios.length * cases.length };
}
