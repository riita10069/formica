import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { CANDIDATE_KINDS, parseRigManifest, textOf, type FixedLayerRules, type FormicaEvent, type ObjectStore } from "@formica/core";
import { parseTaskPrefix, taskPrefix } from "../holdout.ts";
import { candidateKey } from "../roles/triage.ts";
import type { Adoption, AdoptionDecision } from "./adoption.ts";

const run = promisify(execFile);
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
  /** 再生で、採点する側が自分で archive から読んだイベントの数。 */
  readonly events?: number;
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
  /**
   * 再生のとき、採点する側が自分で archive から読み出した、再生したイベント。task の数はここから決め、評価される側の
   * spec や backlog には頼らない。
   */
  readonly replayed?: () => Promise<readonly FormicaEvent[]>;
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
    // holdout は上書きできないので、無いときだけ書く。
    const keys = caseKeys(cases);
    for (const [index, c] of cases.entries()) {
      for (const key of await options.fixed.list(`${c.scenarios}/`)) {
        await options.holdout.putIfAbsent(`${taskPrefix(c.repo, keys[index]!)}fixed-${key.slice(c.scenarios.length + 1)}`, (await options.fixed.get(key)) ?? "");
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
  // ベンチマークは固定の case ごとに、再生は再生したイベントから生まれるはずの仕事ごとに数える。どちらも評価される側の
  // spec や backlog には頼らないので、易しい仕事に替えたり、仕事を減らしたりしても点は上がらない。
  const replayed = options.kind === "replay" ? await (options.replayed?.() ?? Promise.resolve([])) : [];
  const work = options.kind === "benchmark" ? caseKeys(cases).map((key, i) => ({ repo: cases[i]!.repo, key })) : expectedWork(replayed, options.policy());
  const total = work.reduce((sum, w) => sum + scoreOf(verdicts, w), 0);
  const tasks = work.length;
  const regression = options.regression === undefined ? { passed: 0, total: 0 } : await checkRegressions(options, cases, report, sandboxes);
  return { satisfaction: tasks === 0 ? 0 : total / tasks, tasks, regression, ...(options.kind === "replay" ? { events: replayed.length } : {}) };
}

/** judge が残した判定を、リポジトリと task の key ごとにまとめ、最後の採点の satisfaction を返す。 */
async function judged(verdicts: ObjectStore): Promise<Map<string, { repo: string; key: string; satisfaction: number }>> {
  const latest = new Map<string, { repo: string; key: string; at: number; satisfaction: number }>();
  for (const name of await verdicts.list("")) {
    const record = JSON.parse(textOf(await verdicts.get(name)) ?? "{}") as { prefix?: string; satisfaction?: number; at?: number };
    const task = parseTaskPrefix(record.prefix ?? "");
    if (task === undefined) continue;
    const at = Number(record.at ?? 0);
    const satisfaction = Math.min(1, Math.max(0, Number(record.satisfaction ?? 0) || 0));
    const id = `${task.repo}/${task.key}`;
    const seen = latest.get(id);
    if (seen === undefined || at >= seen.at) latest.set(id, { ...task, at, satisfaction });
  }
  return new Map([...latest].map(([id, v]) => [id, { repo: v.repo, key: v.key, satisfaction: v.satisfaction }]));
}

/** 一つの仕事の点。リポジトリが分かれば、そのリポジトリの task だけを見る。分からない障害は、どのリポジトリの task でもよい。 */
function scoreOf(verdicts: Map<string, { repo: string; key: string; satisfaction: number }>, work: { repo?: string; key: string }): number {
  if (work.repo !== undefined) return verdicts.get(`${work.repo}/${work.key}`)?.satisfaction ?? 0;
  return Math.max(0, ...[...verdicts.values()].filter((v) => v.key === work.key).map((v) => v.satisfaction));
}

/** 仕事を生むイベントの種類。Issue と、Sentry と alarm の障害。Slack の会話は数が揃わないので数えない。 */
const WORK_TYPES = [/^github\.issues\.(opened|labeled|reopened)$/, /^sentry\./, /^cloudwatch\.alarm\.alarm$/];

/**
 * 再生したイベントから、formica が受け持つはずの仕事を決める。信頼ポリシーで候補を作れる送信元のイベントだけを、
 * triage と同じ鍵でまとめる。評価される側が何を backlog に積んだかには頼らない。
 */
export function expectedWork(events: readonly FormicaEvent[], policy: TrustPolicy): { repo?: string; key: string }[] {
  const work = new Map<string, { repo?: string; key: string }>();
  for (const event of events) {
    if (!WORK_TYPES.some((t) => t.test(event.type))) continue;
    const labelers = (event.labels ?? []).map((l) => l.by);
    if (!CANDIDATE_KINDS.some((kind) => policy.authorizeCandidate(event.actor, kind, labelers).allowed)) continue;
    const key = candidateKey([event], undefined);
    const repo = event.refs.repo;
    work.set(`${repo ?? "*"}:${key}`, { ...(repo === undefined ? {} : { repo }), key });
  }
  return [...work.values()];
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

/** Meta の候補の採否を決めるための入力。どれも採点する Job の引数で受け取り、評価される側が書ける置き場からは読まない。 */
export interface MetaChange {
  /** 比べる今の版の再生の id。 */
  readonly against: string;
  readonly bundleKey: string;
  readonly sha: string;
  /** 候補の土台の commit。変更した path は、ここからの差分で数える。 */
  readonly base: string;
  /** 新旧に同じく与えた予算。始めた側が決め、引数で渡す。 */
  readonly budget: number;
}

/** 候補の bundle から、土台からの変更した path を git で数える。rename は両方の path として数える。 */
export async function changedPaths(objects: ObjectStore, change: MetaChange, workDir: string): Promise<string[]> {
  for (const sha of [change.sha, change.base]) if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`Not a commit SHA: ${sha}`);
  const bundle = await objects.get(change.bundleKey);
  if (bundle === undefined) throw new Error(`The bundle ${change.bundleKey} is missing`);
  const dir = await mkdtemp(join(workDir, "formica-change-"));
  try {
    await writeFile(join(dir, "c.bundle"), bundle);
    await run("git", ["clone", "--quiet", "--bare", join(dir, "c.bundle"), join(dir, "repo")]);
    const { stdout } = await run("git", ["-C", join(dir, "repo"), "diff", "--no-renames", "--name-only", change.base, change.sha]);
    return stdout.split("\n").filter((p) => p !== "");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * Meta の候補を採るかを、固定層の Rego で決める。採点する Job が、今の版と候補の点と、自分で数えた変更の path から決め、
 * 決定を点の置き場に書く。loops.md のとおり、Harness Improvement Loop の採用条件は自分の外に置く。publisher はこの決定が
 * 採るとなっている commit しか merge しない。
 */
export async function decideMeta(options: {
  readonly objects: ObjectStore;
  readonly adoption: Adoption;
  readonly run: string;
  readonly change: MetaChange;
  readonly workDir: string;
}): Promise<AdoptionDecision> {
  const read = async <T>(key: string): Promise<T | undefined> => {
    const text = textOf(await options.objects.get(key));
    return text === undefined ? undefined : (JSON.parse(text) as T);
  };
  const side = async (id: string) => {
    const score = await read<Score>(`evaluations/scores/${id}/score.json`);
    const report = await read<RunnerReport>(`evaluations/runs/${id}/report.json`);
    return score === undefined || report === undefined
      ? { satisfaction: 0, cost: Number.MAX_SAFE_INTEGER, budget: 0, events: 0 }
      : // 予算は引数で受け、イベントの数は採点する側が自分で数えた値を使う。流す側の報告から取るのはお金だけ。
        { satisfaction: score.satisfaction, cost: report.cost, budget: options.change.budget, events: score.events ?? 0 };
  };
  const paths = await changedPaths(options.objects, options.change, options.workDir);
  const decision = await options.adoption.decide("meta", {
    old: await side(options.change.against),
    new: await side(options.run),
    change: { sha: options.change.sha, paths },
  });
  await options.objects.put(`evaluations/scores/${options.run}/decision.json`, JSON.stringify({ sha: options.change.sha, ...decision }));
  return decision;
}

/** Outer の候補の採否を決めるための入力。どれも採点する Job の引数で受け取る。 */
export interface OuterChange {
  /** 比べる今の版のベンチマークの id。 */
  readonly against: string;
  readonly role: string;
  readonly version: number;
}

/**
 * Outer の候補の版を採るかを、固定層の Rego で決める。採点する Job が、今の版の点が出るまで待ち、両方の点と回帰 scenario の
 * 結果を Rego に渡して、決定を点の置き場に書く。fixed-layer.md のとおり、採用条件はベンチマークのあとに Job で評価する。
 */
export async function decideOuter(options: {
  readonly objects: ObjectStore;
  readonly adoption: Adoption;
  readonly run: string;
  readonly change: OuterChange;
  readonly pollMs?: number;
  readonly deadlineMs?: number;
}): Promise<AdoptionDecision> {
  const read = async <T>(key: string): Promise<T | undefined> => {
    const text = textOf(await options.objects.get(key));
    return text === undefined ? undefined : (JSON.parse(text) as T);
  };
  const deadline = Date.now() + (options.deadlineMs ?? 4 * 60 * 60 * 1000);
  let baseline: Score | undefined;
  while ((baseline = await read<Score>(`evaluations/scores/${options.change.against}/score.json`)) === undefined && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 10_000));
  }
  const candidate = await read<Score>(`evaluations/scores/${options.run}/score.json`);
  const cost = async (id: string) => (await read<RunnerReport>(`evaluations/runs/${id}/report.json`))?.cost ?? Number.MAX_SAFE_INTEGER;
  const decision = await options.adoption.decide("outer", {
    role: options.change.role,
    version: options.change.version,
    baseline:
      baseline === undefined
        ? { satisfaction: 1, cost: 0, regression: { passed: Number.MAX_SAFE_INTEGER, total: 0 } }
        : { satisfaction: baseline.satisfaction, cost: await cost(options.change.against), regression: baseline.regression },
    candidate:
      candidate === undefined
        ? { satisfaction: 0, cost: Number.MAX_SAFE_INTEGER, regression: { passed: 0, total: 0 } }
        : { satisfaction: candidate.satisfaction, cost: await cost(options.run), regression: candidate.regression },
  });
  await options.objects.put(`evaluations/scores/${options.run}/decision.json`, JSON.stringify({ role: options.change.role, version: options.change.version, ...decision }));
  return decision;
}
