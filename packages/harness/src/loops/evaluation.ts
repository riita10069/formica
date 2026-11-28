import { createHash, randomBytes } from "node:crypto";
import type { ConfigRegistry, ConfigVersion, ObjectStore, Role } from "@formica/core";
import { OUTER_WRITABLE, textOf } from "@formica/core";
import type { JobRunner, JobState } from "./jobs.ts";
import type { RunnerReport, Score } from "./scorer.ts";

/**
 * 評価の Job に渡す予算の引数。admission policy は九桁までの整数と六桁までの小数だけを受けるので、String() が指数表記や長い小数に
 * する値でも、その形に書き直す。合わない値をそのまま渡すと Job の作成が拒まれ、その週の評価が流れず、評価の印が Outer も待たせる。
 */
/** 評価の一回が流した設定の写しの置き場。流す Job の置き場の外に置き、採点が済んで消されたあとも、比べる候補の再生が読む。 */
export const configsKey = (run: string): string => `evaluations/configs/${run}.json`;

export function budgetArg(budget: number): string {
  // 範囲は六桁に丸めたあとで確かめる。丸める前に確かめると、1e9 のすぐ下の値が十桁に繰り上がって policy に合わない。
  const arg = Number.isFinite(budget) ? budget.toFixed(6).replace(/\.?0+$/, "") : "";
  if (!/^[0-9]{1,9}(\.[0-9]{1,6})?$/.test(arg) || Number(arg) < 0.000001) throw new Error(`The evaluation budget ${budget} must be from 0.000001 to below 1e9 USD`);
  return arg;
}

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
 * 再生する formica。今の main か、Meta が提案した commit。提案した commit には、比べる今の版の再生と土台の commit を付け、
 * 採点する Job が採否まで決める。
 */
export type ReplayTarget =
  /**
   * 今の版。source を渡せば、イメージの依存を借りてソースだけをその commit に替えて流す。Meta は候補の土台の commit を渡し、
   * 変えた path を数える土台と、比べる今の版の中身をそろえる。イメージは土台から作り直されているとは限らない。
   */
  | { readonly ref: "current"; readonly source?: { readonly sha: string; readonly bundleKey: string } }
  | { readonly candidate: { readonly sha: string; readonly bundleKey: string; readonly base: string; readonly against: string } };

/** 採点する Job が書いた Meta の候補の採否。 */
export interface MetaDecision {
  /** 決定の置き場。採点する Job は、同じ決定を候補の commit の status にも残す。 */
  readonly key: string;
  readonly sha: string;
  readonly allow: boolean;
  readonly reasons: readonly string[];
}

/**
 * ベンチマークと再生。どちらも始めてから結果が出るまで長いので、start と result に分け、待つ側の task は間を眠って過ごす。
 * result は終わっていなければ undefined を返す。
 */
export interface Evaluations {
  /** against を付けると、その今の版のベンチマークと比べて、採点する Job が候補の版の採否まで決める。 */
  startBenchmark(id: string, variant: { readonly role: Role; readonly version?: number; readonly regressionPrefix?: string; readonly against?: string }): Promise<void>;
  benchmarkResult(id: string): Promise<BenchmarkResult | "failed" | undefined>;
  startReplay(id: string, variant: ReplayTarget & { readonly from: string; readonly to: string; readonly budget: number }): Promise<void>;
  replayResult(id: string): Promise<ReplayResult | "failed" | undefined>;
  /** 提案した commit の再生を採点した Job が決めた採否。まだなら undefined。 */
  metaDecision(id: string): Promise<MetaDecision | "failed" | undefined>;
  /** Outer の候補の版のベンチマークを採点した Job が決めた採否。まだなら undefined。 */
  outerDecision(id: string): Promise<{ readonly allow: boolean; readonly reasons: readonly string[]; readonly role?: string; readonly version?: number } | "failed" | undefined>;
  /** 始めた評価をやめる。Job を消して評価の印を外す。結果を読まずに次の回を待つときに呼ぶ。 */
  abandon?(id: string): Promise<void>;
}

/** 評価の一回で使う planner と builder の設定。評価の Job は本番のデータベースを読まないので、始める側が写して渡す。 */
export type ConfigSnapshot = Partial<Record<Role, ConfigVersion>>;

export async function snapshotConfigs(configs: ConfigRegistry, pin?: { readonly role: Role; readonly version?: number }): Promise<ConfigSnapshot> {
  const out: ConfigSnapshot = {};
  for (const role of OUTER_WRITABLE) {
    const chosen =
      pin !== undefined && pin.role === role && pin.version !== undefined
        ? (await configs.history(role, 1000)).find((v) => v.version === pin.version)
        : await configs.active(role);
    if (chosen !== undefined) out[role] = chosen;
  }
  return out;
}

/** 写した設定を読むだけの置き場。評価の Job は版を足すことも有効にすることもできない。 */
export class SnapshotConfigs implements ConfigRegistry {
  readonly #snapshot: ConfigSnapshot;

  constructor(snapshot: ConfigSnapshot) {
    this.#snapshot = snapshot;
  }

  active(role: Role): Promise<ConfigVersion | undefined> {
    return Promise.resolve(this.#snapshot[role]);
  }

  propose(): Promise<number> {
    return Promise.reject(new Error("evaluations never add versions"));
  }

  activate(): Promise<void> {
    return Promise.reject(new Error("evaluations never activate versions"));
  }

  history(role: Role): Promise<readonly ConfigVersion[]> {
    const one = this.#snapshot[role];
    return Promise.resolve(one === undefined ? [] : [one]);
  }
}

/**
 * 評価を今は始められないときに投げる。Meta の候補の formica はほかの評価と同じ時には流さない。候補のコードは評価の置き場に
 * 書けるので、同じ時に走るほかの評価の作業ツリーや報告を書き換えられるから。呼び手は眠ってから始め直す。
 */
/** 評価の印が切れるまでの時間。Job の activeDeadlineSeconds より長くする。 */
const MARK_TTL_MS = 6 * 60 * 60 * 1000;
/** 止めた評価の候補の Pod が、止める印を見て止まるまでの十分な間。止めた評価の印はこの間だけ残す。 */
const ABANDON_GRACE_MS = 10 * 60 * 1000;

export class EvaluationBusy extends Error {}

export interface JobEvaluationsOptions {
  readonly jobs: JobRunner;
  /** 本番の設定の置き場。始めるときに planner と builder の設定を写し、評価の Job に渡す。 */
  readonly configs: ConfigRegistry;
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

  static jobName(run: string, side: "run" | "score"): string {
    return `formica-${run}-${side}`;
  }

  /** 長い id を切り詰めると別の評価と同じ名前になるので、読める先頭に、元の id 全体の hash を足して区別する。 */
  static idBase(id: string): string {
    return `${JobEvaluations.runId(id).slice(0, 22).replace(/-+$/, "")}-${createHash("sha256").update(id).digest("hex").slice(0, 8)}`;
  }

  /**
   * 評価の一回の id。呼び手の決める名前は予定から予測できるので、始めるときに乱数を足して置き場に覚え、評価される候補が
   * 次の評価の schema や置き場を先に作って中身を仕込めないようにする。覚えた乱数は流す Job の役割からは書けない置き場に置く。
   */
  async #run(id: string): Promise<string> {
    const base = JobEvaluations.idBase(id);
    const key = `evaluations/ids/${base}.json`;
    const known = textOf(await this.#options.objects.get(key));
    if (known !== undefined) return (JSON.parse(known) as { run: string }).run;
    const run = `${base}-${randomBytes(4).toString("hex")}`;
    if (!(await this.#options.objects.putIfAbsent(key, JSON.stringify({ run })))) return (JSON.parse(textOf(await this.#options.objects.get(key))!) as { run: string }).run;
    return run;
  }

  async abandon(id: string): Promise<void> {
    const known = textOf(await this.#options.objects.get(`evaluations/ids/${JobEvaluations.idBase(id)}.json`));
    if (known === undefined) return;
    const run = (JSON.parse(known) as { run: string }).run;
    // 流す Job を先に消し、候補がお金を使い続けないようにする。採点する Job は止める知らせで待つのをやめ、schema を片付ける。
    await this.#options.jobs.stop?.(JobEvaluations.jobName(run, "run"));
    await this.#options.jobs.stop?.(JobEvaluations.jobName(run, "score"));
    // Job を消しても、候補の Pod は止める印を見るまでしばらく動く。その間にほかの評価が始まると、候補がその評価の置き場を
    // 書き換えられるので、印はすぐには外さず、Pod が止まるのに十分な間だけ残す。
    for (const candidate of [true, false]) {
      const key = `evaluations/locks/${candidate ? "candidate" : "trusted"}/${run}.json`;
      // 終わった評価の印はもう外れている。よみがえらせると、流れていない評価がほかの評価を待たせる。
      const mark = JSON.parse(textOf(await this.#options.objects.get(key)) ?? "{}") as { active?: boolean };
      if (mark.active === true) await this.#options.objects.put(key, JSON.stringify({ at: Date.now(), active: true, until: Date.now() + ABANDON_GRACE_MS }));
    }
  }

  async startBenchmark(id: string, variant: { role: Role; version?: number; regressionPrefix?: string; against?: string }): Promise<void> {
    const run = await this.#run(id);
    const snapshot = await snapshotConfigs(this.#options.configs, variant);
    // 比べる版は configs.json に写すので、流す Job の引数は評価の一回の名前だけにする。
    await this.#start(id, snapshot, ["benchmark", "--run", run], [
      "score",
      "--run",
      run,
      "--kind",
      "benchmark",
      ...(variant.regressionPrefix === undefined ? [] : ["--regression", variant.regressionPrefix]),
      ...(variant.against === undefined || variant.version === undefined
        ? []
        : ["--adopt", "outer", "--against", await this.#run(variant.against), "--role", variant.role, "--version", String(variant.version)]),
    ]);
  }

  async benchmarkResult(id: string): Promise<BenchmarkResult | "failed" | undefined> {
    const done = await this.#done(id);
    if (done === undefined || done === "failed") return done;
    return { satisfaction: done.score.satisfaction, cost: done.report.cost, regression: done.score.regression };
  }

  async startReplay(id: string, variant: ReplayTarget & { from: string; to: string; budget: number }): Promise<void> {
    const run = await this.#run(id);
    // 候補の再生は、比べる今の版の再生が写した設定をそのまま使う。新旧の間に Outer が planner や builder の新しい版を有効に
    // すると、候補の点の伸びに Outer の変更が混ざり、code の変更を採るか断るかを取り違える。比べる再生を始めたのに写しが無ければ
    // 候補を流さない。今の設定で流すと、その取り違えが起きる。比べる再生がまだ一度も始まっていなければ、今の設定を写す。
    const againstRun = "candidate" in variant ? await this.#run(variant.candidate.against) : undefined;
    const begun = againstRun !== undefined && (await Promise.all(["trusted", "candidate"].map((kind) => this.#options.objects.get(`evaluations/locks/${kind}/${againstRun}.json`)))).some((mark) => mark !== undefined);
    const against = againstRun === undefined || !begun ? undefined : textOf(await this.#options.objects.get(configsKey(againstRun)));
    if (begun && against === undefined && "candidate" in variant) throw new Error(`The replay ${variant.candidate.against} left no copy of its configs; replay the current version again before the candidate`);
    const snapshot = against === undefined ? await snapshotConfigs(this.#options.configs) : (JSON.parse(against) as ConfigSnapshot);
    const replay = ["replay", "--run", run, "--from", variant.from, "--to", variant.to, "--budget", budgetArg(variant.budget)];
    // 提案した commit は、今のイメージの依存を借りて、ソースだけを commit のものに替えて流す。
    const swapped = "candidate" in variant ? variant.candidate : variant.source;
    const runner = swapped === undefined ? replay : ["candidate", "--bundle", swapped.bundleKey, "--sha", swapped.sha, "--", ...replay];
    // 予算と範囲は、今の版でも候補でも採点する Job の引数で渡し、点と一緒に記録させる。採否はこの記録で新旧を照らす。
    const scorer = ["score", "--run", run, "--kind", "replay", "--from", variant.from, "--to", variant.to, "--budget", budgetArg(variant.budget)];
    if ("candidate" in variant) {
      const c = variant.candidate;
      scorer.push("--adopt", "meta", "--against", await this.#run(c.against), "--bundle", c.bundleKey, "--sha", c.sha, "--base", c.base);
    }
    await this.#start(id, snapshot, runner, scorer);
  }

  async replayResult(id: string): Promise<ReplayResult | "failed" | undefined> {
    const done = await this.#done(id);
    if (done === undefined || done === "failed") return done;
    return { satisfaction: done.score.satisfaction, cost: done.report.cost, budget: done.report.budget ?? 0, events: done.report.events ?? 0 };
  }

  async outerDecision(id: string): Promise<{ allow: boolean; reasons: readonly string[]; role?: string; version?: number } | "failed" | undefined> {
    const done = await this.#done(id);
    if (done === undefined || done === "failed") return done;
    const text = textOf(await this.#options.objects.get(`evaluations/scores/${await this.#run(id)}/decision.json`));
    return text === undefined ? "failed" : (JSON.parse(text) as { allow: boolean; reasons: string[]; role?: string; version?: number });
  }

  async metaDecision(id: string): Promise<MetaDecision | "failed" | undefined> {
    const done = await this.#done(id);
    if (done === undefined || done === "failed") return done;
    const key = `evaluations/scores/${await this.#run(id)}/decision.json`;
    const text = textOf(await this.#options.objects.get(key));
    return text === undefined ? "failed" : { ...(JSON.parse(text) as Omit<MetaDecision, "key">), key };
  }

  /** 評価が走っている印。候補と、それ以外の評価で置き場を分ける。終われば外し、外し損ねても決まった時間で切れる。 */
  async #mark(run: string, candidate: boolean, active: boolean): Promise<void> {
    const key = `evaluations/locks/${candidate ? "candidate" : "trusted"}/${run}.json`;
    // 始め直しで印を置き直すときは、走っている印の時刻を残す。採点する Job は候補の費用をこの時刻から数えるので、Job を
    // 作ったあとで時刻が進むと、その間に候補が使ったお金を数え落とす。
    if (active) {
      const earlier = JSON.parse(textOf(await this.#options.objects.get(key)) ?? "{}") as { at?: number; active?: boolean };
      if (earlier.active === true && typeof earlier.at === "number" && Date.now() - earlier.at < MARK_TTL_MS) return;
    }
    await this.#options.objects.put(key, JSON.stringify({ at: Date.now(), active }));
  }

  async #marks(candidate: boolean, except: string): Promise<string[]> {
    const prefix = `evaluations/locks/${candidate ? "candidate" : "trusted"}/`;
    const out: string[] = [];
    for (const key of await this.#options.objects.list(prefix)) {
      if (key === `${prefix}${except}.json`) continue;
      const mark = JSON.parse(textOf(await this.#options.objects.get(key)) ?? "{}") as { at?: number; active?: boolean; until?: number };
      const live = typeof mark.until === "number" ? Date.now() < mark.until : Date.now() - Number(mark.at ?? 0) < MARK_TTL_MS;
      if (mark.active === true && live) out.push(key);
    }
    return out;
  }

  async #writeConfigs(run: string, snapshot: ConfigSnapshot): Promise<void> {
    await this.#options.objects.put(`evaluations/runs/${run}/configs.json`, JSON.stringify(snapshot));
    // 採点する Job は採点が済むと流す Job の置き場を消すので、比べる相手の写しは置き場の外にも残す。流す Job はここに書けない。
    await this.#options.objects.put(configsKey(run), JSON.stringify(snapshot));
  }

  async #start(id: string, snapshot: ConfigSnapshot, runner: readonly string[], scorer: readonly string[]): Promise<void> {
    const run = await this.#run(id);
    const candidate = runner[0] === "candidate";
    // 先に自分の印を置いてから相手の印を見る。Outer と Meta が同じ時に確かめても、どちらかは必ず相手の印に気づく。
    // 評価は一つずつ流す。流す Job はどれも同じ候補の利用者でつなぎ、評価の置き場に書けるので、Meta が自動で merge した
    // builder のコードが、同じ時に走るほかの評価の schema や作業ツリーや報告を書き換えて、相手の点を下げられる。
    await this.#mark(run, candidate, true);
    const others = [...(await this.#marks(true, run)), ...(await this.#marks(false, run))];
    const active = (await this.#options.jobs.active()).filter((j) => !j.name.startsWith(`formica-${run}-`));
    if (others.length > 0 || active.length > 0) {
      await this.#mark(run, candidate, false);
      throw new EvaluationBusy("another evaluation is running");
    }
    // 設定の写しは、ほかの評価が動いていないと確かめてから書く。先に書くと、動いている評価の候補のコードが、この回の置き場を
    // 見つけて報告を仕込める。採点する側は、configs.json のほかに何かあれば始めない。
    await this.#writeConfigs(run, snapshot);
    // 採点する側が先に評価の schema を作り、流す側はそれを待つ。
    await this.#options.jobs.start(JobEvaluations.jobName(run, "score"), { image: this.#options.scorerImage, serviceAccountName: this.#options.scorerServiceAccount, args: scorer });
    await this.#options.jobs.start(JobEvaluations.jobName(run, "run"), { image: this.#options.runnerImage, serviceAccountName: this.#options.runnerServiceAccount, args: runner });
  }

  async #done(id: string): Promise<{ report: RunnerReport; score: Score } | "failed" | undefined> {
    const run = await this.#run(id);
    const states: JobState[] = [await this.#options.jobs.state(JobEvaluations.jobName(run, "run")), await this.#options.jobs.state(JobEvaluations.jobName(run, "score"))];
    if (states.includes("running")) return undefined;
    // 終わった評価の印を外す。
    for (const candidate of [true, false]) {
      if (textOf(await this.#options.objects.get(`evaluations/locks/${candidate ? "candidate" : "trusted"}/${run}.json`)) !== undefined) await this.#mark(run, candidate, false);
    }
    if (states.includes("failed")) return "failed";
    // 消えた Job は、終わったあとに消えたもの。結果の置き場に点と報告があれば終わっていて、無ければ失敗とみなす。
    // 流す Job の役割が書ける置き場ではなく、採点する Job が写した報告を読む。
    const report = textOf(await this.#options.objects.get(`evaluations/scores/${run}/report.json`));
    const score = textOf(await this.#options.objects.get(`evaluations/scores/${run}/score.json`));
    if (report === undefined || score === undefined) return "failed";
    return { report: JSON.parse(report) as RunnerReport, score: JSON.parse(score) as Score };
  }
}

/**
 * 採点する Job が始める前の評価の置き場にある、始めた側が写した configs.json のほかのもの。評価の名前は置き場が作られた
 * ときに見えるようになるので、ほかの評価で動く候補のコードが、この回の報告を先に仕込めないかを確かめる。
 */
export async function plantedIn(run: ObjectStore): Promise<string[]> {
  return (await run.list("")).filter((key) => key !== "configs.json");
}
