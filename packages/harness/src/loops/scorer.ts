import type { GitHubClient } from "@formica/connectors";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { JsonValue } from "@earendil-works/chord/json";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { CANDIDATE_KINDS, parseRigManifest, textOf, type RigManifest, type FixedLayerRules, type FormicaEvent, type MailboxMessage, type ObjectStore, type SessionDirectory } from "@formica/core";
import { viewForAgent } from "@formica/policy";
import { parseTaskPrefix, scoringPrefix } from "../holdout.ts";
import { deliverMailbox } from "../mailbox.ts";
import { createRemoteReplyTask } from "../remote.ts";
import { loadRig, type RoleDeps } from "../roles/common.ts";
import { missingProbeCount, probeList, qaRole } from "../roles/qa.ts";
import { candidateKey } from "../roles/triage.ts";
import { SnapshotConfigs } from "./evaluation.ts";
import type { Adoption, AdoptionDecision } from "./adoption.ts";

const run = promisify(execFile);
import type { TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider, restoreWorktree, SandboxRouter, type ExecAudit, type SandboxProvider } from "@formica/sandbox";
import type { Pool } from "pg";
import { sh } from "../checks.ts";
import { launchProduct, loadScenarios, runDefinedSteps } from "../roles/judge.ts";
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
/** benchmark の case の scenario の置き場の形。固定層の検査も同じ形で確かめ、CI を通った case を採点で投げない。 */
export const CASE_SCENARIOS = /^benchmark\/scenarios\/[\w.-]+$/;

export interface Score {
  readonly satisfaction: number;
  readonly tasks: number;
  /** 再生で、採点する側が自分で archive から読んだイベントの数。 */
  readonly events?: number;
  /** 再生で、始めた側が引数で渡した予算と範囲。新旧が同じ条件で流れたかを、採否で照らす。 */
  readonly budget?: number;
  readonly from?: string;
  readonly to?: string;
  /** 回帰 scenario の結果。results は <owner>/<repo>:<scenario の名前> ごとに通ったか。 */
  readonly regression: { readonly passed: number; readonly total: number; readonly results?: Readonly<Record<string, boolean>> };
  /** 仕事ごとの点。ベンチマークでは固定層の case と同じ順に並ぶ。Inspect AI の task が case ごとの score にする。 */
  readonly works?: readonly { readonly repo?: string; readonly key: string; readonly satisfaction: number }[];
}

export interface ScoreOptions {
  /** 採点の重い sandbox で流した command の記録を受け取る。本番では Pod の標準出力に書く。 */
  readonly sandboxAudit?: (record: ExecAudit) => void;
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
  /**
   * 回帰 scenario の置き場と前置き。only を渡せば、その名前の scenario だけを流す。候補の採点は今の版が流した組だけを流し、
   * 新旧を同じ組で比べる。holdout は足されていくので、何時間も離れて読むと組が変わる。
   */
  readonly regression?: { readonly holdout: ObjectStore; readonly prefix: string; readonly only?: () => Promise<ReadonlySet<string> | undefined> };
  /**
   * 再生で、比べる今の版の採点する Job が書いた採点用の scenario の置き場。渡すと自分では書かずに写して使う。新旧を同じ
   * scenario で測るため。モデルが書く scenario は書くたびに易しさが変わるので、別々に書くと物差しが揃わない。
   */
  readonly scenariosFrom?: ObjectStore;
  /**
   * 再生のとき、採点する側が自分で archive から読み出した、再生したイベント。task の数はここから決め、評価される側の
   * spec や backlog には頼らない。
   */
  readonly replayed?: () => Promise<readonly FormicaEvent[]>;
  /** 再生したイベントの本文の置き場。採点に使う scenario を、信頼できる送信者の文章から書くのに使う。 */
  readonly eventBodies?: ObjectStore;
  /** formica を流す側の報告。まだ終わっていなければ undefined。 */
  readonly report: () => Promise<RunnerReport | undefined>;
  /** 再生の条件。点と一緒に記録する。 */
  readonly replayConditions?: { readonly budget: number; readonly from: string; readonly to: string };
  readonly sandboxes?: SandboxProvider;
  readonly rounds?: number;
  /**
   * 流す Job の報告を待つのをやめる時刻と、process を止める知らせ。どちらかで待つのをやめて投げ、呼び手の後片付けを走らせる。
   * Job の期限で SIGKILL されると、評価の schema と sandbox が残り、候補の利用者への許しも残る。
   */
  readonly deadline?: number;
  readonly signal?: AbortSignal;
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
  // ベンチマークは固定の case ごとに、再生は再生したイベントから生まれるはずの仕事ごとに数える。どちらも評価される側の
  // spec や backlog には頼らないので、易しい仕事に替えたり、仕事を減らしたりしても点は上がらない。
  const replayed = options.kind === "replay" ? await (options.replayed?.() ?? Promise.resolve([])) : [];
  // 障害の仕事はリポジトリを持たない。Sentry も CloudWatch もリポジトリを名指さないからだ。固定層に rig のある allowlist の製品が
  // 一つなら、その製品の仕事とみなす。formica 自身のリポジトリは製品の rig を持たないので数えない。
  const products: string[] = [];
  for (const repo of options.rules().allowlist.repos) if ((await options.fixed.get(`rigs/${repo.replace("/", "__")}.json`)) !== undefined) products.push(repo);
  const work =
    options.kind === "benchmark"
      ? caseKeys(cases).map((key, i) => ({ repo: cases[i]!.repo, key, event: undefined as FormicaEvent | undefined }))
      : expectedWork(replayed, options.policy(), options.rules(), new Set(cases.map((c) => c.repo))).map((w) => ({
          repo: w.repo ?? (products.length === 1 ? products[0] : undefined),
          key: w.key,
          event: w.event,
        }));
  const sandboxes = options.sandboxes ?? new LocalDaemonProvider();
  // 採点にだけ使う scenario を、評価される側が書けない置き場に先に置く。ベンチマークは固定層の case の scenario を、
  // 再生は再生したイベントの信頼できる文章から、この process の QA に書かせる。
  if (options.kind === "benchmark") {
    for (const [index, c] of cases.entries()) {
      const w = work[index]!;
      const prefix = scoringPrefix(w.repo!, w.key);
      // case の scenario は、採点する Job のほかは読めない置き場の下にあるものだけを使う。
      if (!CASE_SCENARIOS.test(c.scenarios)) throw new Error(`The case's scenarios must live under benchmark/scenarios/: ${c.scenarios}`);
      // 採点用の置き場は、この process が書くまで空でなければならない。先に何かあれば、誰かが基準を仕込んだとみなして止める。
      if ((await options.holdout.list(prefix)).length > 0) throw new Error(`${prefix} was not empty before scoring`);
      for (const key of await options.fixed.list(`${c.scenarios}/`)) {
        if (!(await options.holdout.putIfAbsent(`${prefix}${key.slice(c.scenarios.length + 1)}`, (await options.fixed.get(key)) ?? ""))) throw new Error(`${prefix} changed while scoring`);
      }
    }
  } else if (options.scenariosFrom !== undefined) {
    const from = options.scenariosFrom;
    // 写す先は、この process が写すまで空でなければならない。別名の file が先にあれば、それも点に入ってしまう。
    if ((await options.holdout.list("holdout/scoring/")).length > 0) throw new Error("holdout/scoring/ was not empty before scoring");
    const keys = await from.list("holdout/scoring/");
    if (keys.length === 0) throw new Error("the replay of the current formica wrote no scoring scenarios to compare against");
    for (const key of keys) {
      if (!(await options.holdout.putIfAbsent(key, (await from.get(key)) ?? ""))) throw new Error(`${key} changed while scoring`);
    }
  } else {
    await writeScoringScenarios(options, work, sandboxes);
  }
  const names = new Map<string, string[]>();
  for (const w of work) {
    if (w.repo === undefined) continue;
    names.set(`${w.repo}/${w.key}`, (await loadScenarios(options.holdout, scoringPrefix(w.repo, w.key))).scenarios.map((sc) => sc.name));
  }
  const formica = await startFormica({
    pool: options.pool,
    schema: options.schema,
    holder: "scorer",
    budget: "evaluation",
    roles: ["judge", "qa"],
    // 採点する process は、judge と QA の作業の session だけを受け持つ。PR を見つけて採点を頼む役割の会話は、評価される側の
    // process が受け持つ。どの build をどの scenario で確かめたかの観察は、ここで動く作業の session だけが残す。
    scopes: { judge: "desks", qa: "desks" },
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
      if (options.signal?.aborted === true || (options.deadline !== undefined && Date.now() > options.deadline)) break;
      await formica.tick(BACKGROUND_CONTEXT);
      report = await options.report();
      if (report === undefined) await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 10));
    }
  } finally {
    await formica.stop();
  }
  if (report === undefined) throw new Error("the run did not finish");
  const observed = await judged(options.verdicts);
  // どの製品の仕事か決まらない障害は、採点の scenario を書けず、judge の判定とも結び付かない。数に入れると、対応がどれだけ良く
  // なっても 0 点のまま分母だけを増やすので、数えない。
  const scored = work.filter((w) => w.repo !== undefined);
  const works = scored.map((w) => ({ repo: w.repo!, key: w.key, satisfaction: scoreOf(names.get(`${w.repo}/${w.key}`) ?? [], observed.get(`${w.repo}/${w.key}`)) }));
  const total = works.reduce((sum, w) => sum + w.satisfaction, 0);
  const tasks = scored.length;
  const regression = options.regression === undefined ? { passed: 0, total: 0 } : await checkRegressions(options, cases, report, sandboxes);
  return {
    satisfaction: tasks === 0 ? 0 : total / tasks,
    tasks,
    regression,
    works,
    ...(options.kind === "replay" ? { events: replayed.length, ...(options.replayConditions ?? {}) } : {}),
  };
}

/**
 * 再生の仕事ごとに、採点にだけ使う scenario をこの process の QA に書かせる。QA に渡すのは、評価される側の PM が書いた spec ではなく、
 * 再生したイベントを信頼ポリシーで見せたままの文章と、固定層の vision と rig の probe。QA の会話はこの process のメモリの上にだけ置き、
 * 評価される側が書けるデータベースには置かない。
 */
async function writeScoringScenarios(
  options: ScoreOptions,
  work: readonly { readonly repo?: string | undefined; readonly key: string; readonly event?: FormicaEvent | undefined }[],
  sandboxes: SandboxProvider,
): Promise<void> {
  const router = new SandboxRouter({ provider: sandboxes, pool: "node", idleMs: 60_000, ...(options.sandboxAudit === undefined ? {} : { audit: options.sandboxAudit }) });
  const vision = textOf(await options.fixed.get("vision.md")) ?? "";
  const replies: MailboxMessage[] = [];
  const directory = {
    create: () => Promise.resolve(),
    send: (_id: string, _sessionId: string, message: MailboxMessage) => (replies.push(message), Promise.resolve()),
  } as unknown as SessionDirectory;
  const deps: RoleDeps = {
    models: options.models,
    model: options.model,
    rules: options.rules,
    policy: options.policy,
    objects: options.objects,
    holdout: options.holdout,
    fixed: options.fixed,
    router,
    configs: new SnapshotConfigs({}),
    scoringQa: true,
  };
  try {
    for (const [index, w] of work.entries()) {
      if (w.repo === undefined || w.event === undefined) continue;
      const rig = textOf(await options.fixed.get(`rigs/${w.repo.replace("/", "__")}.json`));
      if (rig === undefined) continue;
      const body = w.event.bodyRef === undefined ? undefined : textOf(await options.eventBodies?.get(w.event.bodyRef));
      const view = viewForAgent(options.policy(), w.event, body);
      if ((await options.holdout.list(scoringPrefix(w.repo, w.key))).length > 0) throw new Error(`${scoringPrefix(w.repo, w.key)} was not empty before scoring`);
      const sessionId = `scoring-qa-${index}`;
      const services = { sessionId, directory };
      const replyTask = createRemoteReplyTask(services);
      const opened = await qaRole(deps).open({ sessionId, storage: new MemoryStorage() as never, services, replyTask, onWake: () => undefined }, BACKGROUND_CONTEXT);
      try {
        // 採点する QA にも、作業の QA と同じく probe が何を走らせるかを見せる。名前だけだと別の命令の probe に step を当て、
        // judge が正しい候補を落とし、採否の点がずれる。
        const message: MailboxMessage = {
          kind: "submit",
          requestId: `scoring:${index}`,
          content: scoringRequest(parseRigManifest(JSON.parse(rig)), vision, view.text),
          replyTo: { sessionId: "scorer", taskId: 0, key: `scoring-${index}` },
          entry: { kind: "formica.request", data: { scenarioPrefix: scoringPrefix(w.repo, w.key), rig: JSON.parse(rig) as JsonValue } },
        };
        const before = replies.length;
        await deliverMailbox(
          opened.harness,
          { sessionId, directory: { ...directory, pending: () => Promise.resolve([{ id: `scoring-${index}`, sessionId, message }]), ack: () => Promise.resolve(), fail: () => Promise.resolve(false) } },
          replyTask,
          { conversationFor: (ctx) => opened.conversationFor(ctx), abort: () => Promise.resolve(), report: () => undefined },
          BACKGROUND_CONTEXT,
        );
        for (let i = 0; i < (options.rounds ?? 100_000) && replies.length === before; i++) {
          // 止める知らせか期限で、採点用の scenario を待つのもやめる。猶予のうちに後片付けへ進むため。
          if (options.signal?.aborted === true || (options.deadline !== undefined && Date.now() > options.deadline)) throw new Error("the scorer stopped while QA was writing scoring scenarios");
          opened.harness.resume();
          await new Promise((resolve) => setTimeout(resolve, options.pollMs ?? 10));
        }
        // probe の足りない振る舞いは、どの候補でも judge が確かめられない。新旧を同じ scenario で比べるので点はずれないが、
        // 固定層の rig に probe を足すよう人が気づけるように残す。
        const reply = replies[replies.length - 1];
        const missing = reply?.kind === "signal" ? missingProbeCount((reply.value as { result?: Record<string, unknown> } | null)?.result) : 0;
        if (missing > 0) options.log?.("scoring QA found behaviors no rig probe can observe", { repo: w.repo, missing, holdout: `${scoringPrefix(w.repo, w.key)}missing-probes/` });
      } finally {
        await opened.harness.close(BACKGROUND_CONTEXT);
      }
    }
  } finally {
    await router.close(BACKGROUND_CONTEXT);
  }
}

/** 採点する QA への依頼の文。作業の QA と同じ probe の一覧を付ける。 */
export function scoringRequest(rig: RigManifest, vision: string, spec: string): string {
  return `Write acceptance scenarios and step definitions for this spec.\n\n${probeList(rig)}\n\n# Vision\n${vision}\n\n# Spec\n${spec}`;
}

/** judge が残した採点の観察を、リポジトリと task の key ごとにまとめ、最後のものを返す。 */
async function judged(verdicts: ObjectStore): Promise<Map<string, Record<string, boolean>>> {
  const latest = new Map<string, { at: number; scoring: Record<string, boolean> }>();
  for (const name of await verdicts.list("")) {
    const record = JSON.parse(textOf(await verdicts.get(name)) ?? "{}") as { prefix?: string; scoring?: Record<string, boolean>; at?: number };
    const task = parseTaskPrefix(record.prefix ?? "");
    if (task === undefined) continue;
    const at = Number(record.at ?? 0);
    const id = `${task.repo}/${task.key}`;
    const seen = latest.get(id);
    if (seen === undefined || at >= seen.at) latest.set(id, { at, scoring: record.scoring ?? {} });
  }
  return new Map([...latest].map(([id, v]) => [id, v.scoring]));
}

/** 一つの仕事の点。採点にだけ使う scenario のうち、step definition で観察して通ったものの割合。scenario が無ければ 0。 */
function scoreOf(names: readonly string[], observed: Record<string, boolean> | undefined): number {
  if (names.length === 0) return 0;
  return names.filter((n) => observed?.[n] === true).length / names.length;
}

/** 仕事を生むイベントの種類。Issue と、Sentry と alarm の障害と、GitHub の security の alert。Slack の会話は数が揃わないので数えない。 */
const WORK_TYPES = [/^github\.issues\.(opened|labeled|reopened)$/, /^sentry\./, /^cloudwatch\.alarm\.alarm$/, /^github\.security_alert\./];

/**
 * 再生したイベントから、formica が受け持つはずの仕事を決める。信頼ポリシーで候補を作れる送信元のイベントだけを、
 * triage と同じ鍵でまとめる。評価される側が何を backlog に積んだかには頼らない。
 */
export function expectedWork(
  events: readonly FormicaEvent[],
  policy: TrustPolicy,
  rules?: Pick<FixedLayerRules, "kpi" | "allowlist">,
  mocked?: ReadonlySet<string>,
): { repo?: string; key: string; event: FormicaEvent }[] {
  const work = new Map<string, { repo?: string; key: string; event: FormicaEvent }>();
  // 再生の mock には範囲の中で立った Issue しか無いので、範囲より前に立った Issue へのラベルや開き直しは仕事に数えない。
  const opened = new Set(events.filter((e) => e.type === "github.issues.opened" && e.refs.repo !== undefined && e.refs.issue !== undefined).map((e) => `${e.refs.repo}#${e.refs.issue}`));
  const kpiAlarms = new Set((rules?.kpi ?? []).flatMap((k) => (k.alarm === undefined ? [] : [k.alarm])));
  for (const event of events) {
    if (!WORK_TYPES.some((t) => t.test(event.type))) continue;
    if (event.source === "github" && event.type.startsWith("github.issues.") && event.refs.issue !== undefined && !opened.has(`${event.refs.repo}#${event.refs.issue}`)) continue;
    // KPI の alarm は PM に届く知らせで、triage の候補にはならない。allowlist の外のリポジトリの Issue は、PM が渡さない。
    if (event.refs.alarm !== undefined && kpiAlarms.has(event.refs.alarm)) continue;
    if (rules !== undefined && event.refs.repo !== undefined && !rules.allowlist.repos.includes(event.refs.repo)) continue;
    // 再生の mock には固定層のベンチマークの雛形があるリポジトリしか無く、ほかのリポジトリへの動きは飛ばすので、仕事に数えない。
    if (mocked !== undefined && event.refs.repo !== undefined && !mocked.has(event.refs.repo)) continue;
    const labelers = (event.labels ?? []).map((l) => l.by);
    if (!CANDIDATE_KINDS.some((kind) => policy.authorizeCandidate(event.actor, kind, labelers).allowed)) continue;
    const key = candidateKey([event], undefined);
    const repo = event.refs.repo;
    const id = `${repo ?? "*"}:${key}`;
    if (!work.has(id)) work.set(id, { ...(repo === undefined ? {} : { repo }), key, event });
  }
  // 再生は archive のイベントを流し終えてから formica を動かすので、人があとで閉じた Issue は、formica が見る前に閉じている。閉じた
  // Issue には spec も PR もできず、0 点のまま分母だけが増える。範囲の中で人が閉じ、開き直さなかった Issue は仕事に数えない。
  const closed = new Set<string>();
  for (const event of events) {
    if (event.actor.kind !== "person" || event.refs.repo === undefined || event.refs.issue === undefined) continue;
    const issue = `${event.refs.repo}#${event.refs.issue}`;
    if (event.type === "github.issues.closed") closed.add(issue);
    else if (event.type === "github.issues.reopened") closed.delete(issue);
  }
  return [...work.values()].filter((w) => w.event.refs.repo === undefined || w.event.refs.issue === undefined || !closed.has(`${w.event.refs.repo}#${w.event.refs.issue}`));
}

/**
 * 新しい版に流させる回帰 scenario の組。比べる今の版の採点が残した、scenario ごとの結果の鍵 (<repo>:<name>) を読む。今の版と
 * 違う組を流すと、採用条件が新旧を scenario ごとに比べられず、候補を断る。結果が無ければ undefined を返し、絞らない。
 */
export async function regressionsRunBy(objects: ObjectStore, against: string): Promise<ReadonlySet<string> | undefined> {
  const text = textOf(await objects.get(`evaluations/scores/${against}/score.json`));
  const results = text === undefined ? undefined : (JSON.parse(text) as Score).regression.results;
  return results === undefined ? undefined : new Set(Object.keys(results));
}

/** 一つのリポジトリの回帰 scenario のうち、流す組に入るもの。組が無ければすべて。 */
export const regressionsToRun = <T extends { readonly name: string }>(scenarios: readonly T[], repo: string, only: ReadonlySet<string> | undefined): T[] =>
  only === undefined ? [...scenarios] : scenarios.filter((s) => only.has(`${repo}:${s.name}`));

/**
 * merge されたあとの main に、回帰 scenario を judge と同じやり方で流す。QA は回帰 scenario を、反応を受けた PR のリポジトリの
 * 下 (holdout/regression/<owner>/<repo>/<PR>/) に書く。流せるのは benchmark の case があり main のあるリポジトリの scenario だけ
 * なので、数えるのもそれだけにする。流せないリポジトリの scenario を数に入れると、どの候補も通るようにならず、Outer の採用条件が
 * いつまでも候補を断る。
 */
export async function checkRegressions(options: ScoreOptions, cases: readonly BenchmarkCase[], report: RunnerReport, sandboxes: SandboxProvider) {
  const regression = options.regression!;
  const only = await regression.only?.();
  const router = new SandboxRouter({ provider: sandboxes, pool: "node", idleMs: 60_000, ...(options.sandboxAudit === undefined ? {} : { audit: options.sandboxAudit }) });
  const results: Record<string, boolean> = {};
  try {
    for (const repo of [...new Set(cases.map((c) => c.repo))]) {
      const main = report.mains.find((m) => m.repo === repo);
      if (main === undefined) continue;
      const loaded = await loadScenarios(regression.holdout, `${regression.prefix}${repo}/`);
      const scenarios = regressionsToRun(loaded.scenarios, repo, only);
      if (scenarios.length === 0) continue;
      for (const s of scenarios) results[`${repo}:${s.name}`] = false;
      // judge と同じく loadRig で読み、固定層の playbook の file も sandbox に置く。直に読むと file が置かれず、file を使う周りの
      // 部品が起動せず、採点そのものが投げて、どの候補も採られない。
      const rig = await loadRig(options.fixed, repo);
      const { env } = await router.heavy(`regression-${repo}`, {}, undefined, rig.pool);
      await restoreWorktree(env, options.objects, { sha: main.sha, bundleKey: main.bundleKey }, env.cwd, BACKGROUND_CONTEXT);
      for (const command of rig.setup) {
        const result = await sh(env, command, BACKGROUND_CONTEXT);
        if (result.exitCode !== 0) throw new Error(`rig setup failed for ${repo}: ${command}\n${result.output.slice(-2000)}`);
      }
      // judge と同じく、製品を起動してから probe を流す。
      await launchProduct(env, rig, BACKGROUND_CONTEXT);
      for (const o of await runDefinedSteps(env, rig, scenarios, loaded.steps, BACKGROUND_CONTEXT)) results[`${repo}:${o.scenario}`] = o.result === "passed";
    }
  } finally {
    await router.close(BACKGROUND_CONTEXT);
  }
  const names = Object.keys(results);
  return { passed: names.filter((n) => results[n]).length, total: names.length, results };
}

/** Meta の候補の採否を決めるための入力。どれも採点する Job の引数で受け取り、評価される側が書ける置き場からは読まない。 */
export interface MetaChange {
  /** 比べる今の版の再生の id。 */
  readonly against: string;
  readonly bundleKey: string;
  readonly sha: string;
  /** 候補の土台の commit。変更した path は、ここからの差分で数える。 */
  readonly base: string;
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
 * 決定を点の置き場に書く。loops.md のとおり、Harness Improvement Loop の採用条件は自分の外に置く。決定は commit status として
 * PR にも残り、formica のリポジトリの ruleset は、採ると決めた commit しか merge させない。
 */
export async function decideMeta(options: {
  readonly objects: ObjectStore;
  readonly adoption: Adoption;
  readonly run: string;
  readonly change: MetaChange;
  readonly workDir: string;
  /** 候補が使ったお金。候補の手が届かない記録から採点する Job が数えたもの。あれば候補の報告の cost より先に使う。 */
  readonly candidateCost?: number;
}): Promise<AdoptionDecision> {
  const read = async <T>(key: string): Promise<T | undefined> => {
    const text = textOf(await options.objects.get(key));
    return text === undefined ? undefined : (JSON.parse(text) as T);
  };
  const side = async (id: string) => {
    const score = await read<Score>(`evaluations/scores/${id}/score.json`);
    const report = await read<RunnerReport>(`evaluations/scores/${id}/report.json`);
    return score === undefined || report === undefined
      ? { satisfaction: 0, cost: Number.MAX_SAFE_INTEGER, budget: 0, events: 0, from: "", to: "" }
      : // 予算と範囲とイベントの数は、それぞれの採点する Job が記録した値を使う。流す側の報告から取るのはお金だけ。
        { satisfaction: score.satisfaction, cost: report.cost, budget: score.budget ?? 0, events: score.events ?? 0, from: score.from ?? "", to: score.to ?? "" };
  };
  const candidate = await side(options.run);
  const old = await side(options.change.against);
  // 採点する Job が Bedrock の記録から費用を数えられなかった回は、report.json の cost が null になる。null は Rego の比べ算で
  // どの条件にも当たらず、予算超えの拒みが消えるので、ここで採らないと決める。
  const uncounted = unmetered({ [options.change.against]: old.cost, ...(options.candidateCost === undefined ? { [options.run]: candidate.cost } : {}) });
  if (uncounted !== undefined) {
    await options.objects.put(`evaluations/scores/${options.run}/decision.json`, JSON.stringify({ sha: options.change.sha, paths: [], ...uncounted }));
    return uncounted;
  }
  const paths = await changedPaths(options.objects, options.change, options.workDir);
  const decision = await options.adoption.decide("meta", {
    old,
    new: options.candidateCost === undefined ? candidate : { ...candidate, cost: Number.isFinite(options.candidateCost) ? options.candidateCost : Number.MAX_SAFE_INTEGER },
    change: { sha: options.change.sha, paths },
  });
  // 数えた path も決定に残す。status は候補の commit に付くので、branch に別の commit が積まれれば、その head には付かない。
  await options.objects.put(`evaluations/scores/${options.run}/decision.json`, JSON.stringify({ sha: options.change.sha, paths, ...decision }));
  return decision;
}

/** 費用を数えられなかった回があれば、採らない決定を返す。数えられなかった費用は report.json で null か数でない値になる。 */
function unmetered(costs: Record<string, unknown>): AdoptionDecision | undefined {
  const missing = Object.entries(costs).filter(([, cost]) => typeof cost !== "number" || !Number.isFinite(cost)).map(([id]) => id);
  return missing.length === 0 ? undefined : { allow: false, reasons: missing.map((id) => `the cost of the evaluation ${id} could not be counted from the Bedrock records`) };
}

/** Meta の候補の採否を残す commit status の context。formica のリポジトリの ruleset は、この status の success を merge の条件にする。 */
export const SCORER_STATUS = "formica/scorer";

/** 採点する Job の決定を、候補の commit の status として残す。 */
export async function reportScorerStatus(github: Pick<GitHubClient, "createStatus">, repo: string, sha: string, decision: AdoptionDecision): Promise<void> {
  await github.createStatus(repo, sha, {
    state: decision.allow ? "success" : "failure",
    context: SCORER_STATUS,
    description: decision.allow ? "The scorer adopted this change." : `Not adopted: ${decision.reasons.join("; ")}`,
  });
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
  const cost = async (id: string) => (await read<RunnerReport>(`evaluations/scores/${id}/report.json`))?.cost ?? Number.MAX_SAFE_INTEGER;
  const uncounted = unmetered({
    ...(baseline === undefined ? {} : { [options.change.against]: (await read<RunnerReport>(`evaluations/scores/${options.change.against}/report.json`))?.cost }),
    ...(candidate === undefined ? {} : { [options.run]: (await read<RunnerReport>(`evaluations/scores/${options.run}/report.json`))?.cost }),
  });
  if (uncounted !== undefined) {
    await options.objects.put(`evaluations/scores/${options.run}/decision.json`, JSON.stringify({ role: options.change.role, version: options.change.version, ...uncounted }));
    return uncounted;
  }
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
