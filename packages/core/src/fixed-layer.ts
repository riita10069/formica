import { createHash } from "node:crypto";
import type { CandidateKind } from "./candidates.ts";

/**
 * 固定層の規則のうち harness が読む部分。人間が CUE で書き、instance の CI と terraform apply で検証して JSON に
 * 書き出したものを、どのループの role からも書けないオブジェクトストアから読む。
 */
export interface FixedLayerRules {
  readonly version: string;
  readonly allowlist: {
    readonly people: readonly { readonly name: string; readonly github?: string; readonly slack?: string }[];
    readonly repos: readonly string[];
    readonly channels: readonly string[];
  };
  readonly budgets: {
    /** Inner Loop の task 一件の上限。超えたら task を PM に戻す。 */
    readonly task: { readonly maxCostUsd: number; readonly maxBuilderRuns: number; readonly maxJudgeRounds: number };
    readonly outer: { readonly maxCostUsd: number };
    readonly meta: { readonly maxCostUsd: number };
    readonly benchmark: { readonly maxCostUsd: number };
  };
  readonly wip: { readonly maxRunningTasks: number };
  /** alarm は KPI の metric を見る CloudWatch の alarm。状態が変わると PM が起きる。 */
  readonly kpi: readonly { readonly name: string; readonly target: number; readonly unit: string; readonly alarm?: string }[];
  readonly judge: { readonly threshold: number };
  /**
   * 障害の扱い。maxIssuesPerDay は triage が一日に立てる障害の Issue の上限、logGroups は triage が Logs Insights で読んでよい
   * CloudWatch Logs の log group。IAM の role も同じ log group にしか読めない。
   */
  readonly incidents?: { readonly maxIssuesPerDay?: number; readonly logGroups?: readonly string[] };
  /** CI の結果として数える GitHub App の slug。 */
  readonly ci: { readonly apps: readonly string[] };
  readonly schedule: {
    /** PM が毎朝の計画を立てる時刻。UTC の時。 */
    readonly pmMorningHourUtc: number;
    /** 週に一度 Slack に進捗を書く曜日。0 が日曜。 */
    readonly progressWeekday: number;
    readonly outerHourUtc: number;
    readonly metaWeekday: number;
  };
  /** 停止スイッチ。止めたループは新しい仕事を始めず、動いているツール呼び出しも次から拒む。 */
  readonly stop: { readonly all: boolean; readonly inner: boolean; readonly outer: boolean; readonly meta: boolean; readonly secretary?: boolean };
  /**
   * secretary と話せる人。github は話す人の GitHub の login で、その人の session の名前になる。CLI はその人の ServiceAccount
   * formica-secretary-<小文字の login> の token で名乗り、gateway が Kubernetes の TokenReview で確かめる。token を作れるのは、
   * Kubernetes の RBAC がその ServiceAccount の token を作ることを許した人だけ。maxSchedules は一人が持てる有効な予定の数。
   * maxRequestsPerDay は、一人が本人の確かめを経て formica に送れる頼みの、24 時間あたりの数。
   */
  readonly secretary?: SecretaryRules;
  /**
   * 人間の Code Owner の承認が要るパス。認証、課金、ほかのシステムが読むデータの形のように、誤りが高くつき、安く確かめられない
   * ところに置く。judge はこのパスに触る PR を確かめても approve せず、人間に回す。Addy Osmani の Software Factories, Light and
   * Dark の、明かりを残す場所を決める考え方に倣う。
   */
  readonly humanReview?: readonly { readonly repo: string; readonly paths: readonly string[] }[];
  /**
   * エージェントが web で読んでよいサイト。検索は Amazon の索引に問い合わせるだけなのでどの役割でも使えるが、ページを読む
   * web_fetch は、ここに書いた名前の https だけを開く。*.example.com は下の名前すべてに当たる。書かなければ web_fetch は使えない。
   */
  readonly web?: { readonly fetchDomains: readonly string[] };
  /**
   * スケールの上限。役割の Pod は KEDA で仕事の量に合わせて増やすが、ここに書いた資源を越えては増やさない。models は Bedrock の
   * モデルごとの TPM の quota と同時の呼び出しの数で、LLM の呼び出しもこれを越えないよう待たせる。書かなければ上限を設けない。
   */
  readonly scaling?: ScalingRules;
  /**
   * ファクトリーのどこでも使わせないもの。供給網の事故が知られたら人間がここに書き、render.mjs のイメージの書き出し、skill の
   * 読み込み、MCP のサーバーの起動、builder の確かめが次から断る。
   */
  readonly denylist?: Denylist;
  /** 送信元ごとに作ってよい候補の種類。Cedar のポリシーと同じ内容を、triage の prompt に見せるために持つ。 */
  readonly candidateKinds: {
    readonly trustedPerson: readonly CandidateKind[];
    readonly system: readonly CandidateKind[];
  };
}

export interface Denylist {
  /** イメージの digest。sha256:<64 桁>。tag は付け替えられるので、断るのは中身を指す digest で書く。 */
  readonly images?: readonly string[];
  /** SKILL.md の中身の sha256。名前は同じでも中身が変わればほかの skill なので、中身で断る。 */
  readonly skills?: readonly string[];
  /** Agent の YAML の MCP のサーバーの名前。 */
  readonly mcpServers?: readonly string[];
  /** lockfile に書かれる name@version。 */
  readonly packages?: readonly string[];
}

const DENYLIST_PATTERNS: Readonly<Record<keyof Denylist, RegExp>> = {
  images: /^sha256:[0-9a-f]{64}$/,
  skills: /^[0-9a-f]{64}$/,
  mcpServers: /^[a-z][a-z0-9-]*$/,
  packages: /^@?[^@\s]+@[^@\s]+$/,
};

/** イメージの参照が digest を持てば返す。tag だけの参照は中身を決めないので undefined。 */
export const imageDigest = (ref: string): string | undefined => /@(sha256:[0-9a-f]{64})$/.exec(ref)?.[1];

/** 固定層が断るイメージか。digest の無い参照は、断るかどうかを決められないので、断る digest があれば断る。 */
export function deniedImage(rules: Pick<FixedLayerRules, "denylist">, ref: string): string | undefined {
  const denied = rules.denylist?.images ?? [];
  if (denied.length === 0) return undefined;
  const digest = imageDigest(ref);
  if (digest === undefined) return `${ref} has no digest, so it cannot be checked against the fixed layer's image denylist`;
  return denied.includes(digest) ? `${ref} is on the fixed layer's image denylist` : undefined;
}

export const deniedSkill = (rules: Pick<FixedLayerRules, "denylist">, sha256: string): boolean => (rules.denylist?.skills ?? []).includes(sha256);
export const deniedMcpServer = (rules: Pick<FixedLayerRules, "denylist">, name: string): boolean => (rules.denylist?.mcpServers ?? []).includes(name);

export interface ScalingRules {
  /** モデルの ID ごとの上限。tpm は一分あたりの token の数で、Bedrock の Service Quotas の値に合わせる。 */
  readonly models: Readonly<Record<string, { readonly tpm: number; readonly concurrency: number }>>;
  /** 同時に動かしてよい重い sandbox の数。sandbox を使う役割は、これを越えて Pod を増やさない。 */
  readonly sandboxes: number;
  /** Aurora の max_connections のうち、formica の役割の Pod が使ってよい割合。 */
  readonly connectionShare: number;
  /** まだ記録が無いときの、一つの session が一分に使う token の見積もり。 */
  readonly tpmPerSession: number;
  /** quota のうち、上限の計算に使う割合。残りは見積もりの外れのために空けておく。 */
  readonly headroom: number;
  /**
   * モデルの TPM と同時の数のうち、評価の Job に分ける割合。評価は本番と同じアカウントの quota を使うが、記録は評価の schema に
   * 残り本番の窓から見えないので、初めから分けておき、合わせても固定層の上限を越えないようにする。省けば 0.25。
   */
  readonly evaluationShare?: number;
  /**
   * 本番の分のうち、builder に分ける割合。モデルの TPM と同時の数と、重い sandbox の数に効く。builder の利用者は builder の名の
   * 行なら自由に書けるので、分けずに数えると、偽の行でほかの役割の分を奪える。省けば 0.5。
   */
  readonly builderShare?: number;
}

/** 省いたときの、評価の Job に分ける割合。 */
export const DEFAULT_EVALUATION_SHARE = 0.25;
/** 省いたときの、本番のうち builder に分ける割合。 */
export const DEFAULT_BUILDER_SHARE = 0.5;
/** 一つの Pod が同時に動かす session の既定の数。operator の defaultCapacity と同じ。sandbox を使う Pod は、その数だけ sandbox を数える。 */
export const DEFAULT_POD_CAPACITY = 8;

/** 評価に分ける TPM と同時の数。本番はこれを引いた残りを使うので、二つを足しても固定層の上限と同じになる。 */
const evaluationPart = (limit: { readonly tpm: number; readonly concurrency: number }, share: number) => ({
  tpm: Math.floor(limit.tpm * share),
  concurrency: Math.floor(limit.concurrency * share),
});

/**
 * 本番か評価の process が使ってよいモデルの上限。評価は評価の分だけ、本番はそれを引いた残りを使い、足しても固定層の上限を越えない。
 * どちらの分も一つ以上になることは、parseFixedLayerRules が確かめる。
 */
export function modelLimitsFor(scaling: ScalingRules, budget: "production" | "evaluation", role?: string): ScalingRules["models"] {
  const share = scaling.evaluationShare ?? DEFAULT_EVALUATION_SHARE;
  const builderShare = scaling.builderShare ?? DEFAULT_BUILDER_SHARE;
  return Object.fromEntries(
    Object.entries(scaling.models).map(([model, limit]) => {
      const evaluation = evaluationPart(limit, share);
      const part = budget === "evaluation" ? evaluation : { tpm: limit.tpm - evaluation.tpm, concurrency: limit.concurrency - evaluation.concurrency };
      // 役割を名指せば、その分をさらに builder とほかの役割に分ける。窓はそれぞれ同じ側の役割の呼び出しだけを数える。
      if (role === undefined) return [model, part];
      const builder = evaluationPart(part, builderShare);
      return [model, role === "builder" ? builder : { tpm: part.tpm - builder.tpm, concurrency: part.concurrency - builder.concurrency }];
    }),
  );
}

export interface SecretaryRules {
  readonly people: readonly { readonly github: string }[];
  readonly maxSchedules?: number;
  readonly maxRequestsPerDay?: number;
}

export type Loop = "inner" | "outer" | "meta" | "secretary";

/** glob を正規表現にする。** は / をまたぎ、* と ? はまたがない。 */
export function globPattern(glob: string): RegExp {
  let out = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i]!;
    if (c === "*" && glob[i + 1] === "*") {
      out += glob[i + 2] === "/" ? "(?:.*/)?" : ".*";
      i += glob[i + 2] === "/" ? 2 : 1;
    } else if (c === "*") out += "[^/]*";
    else if (c === "?") out += "[^/]";
    else out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`^${out}$`);
}

/**
 * CODEOWNERS のパスの書き方を正規表現にする。humanReview には製品の CODEOWNERS と同じパスを書くので、同じ意味で読む。先頭の
 * / はリポジトリの根に固定し、末尾の / はその下のすべてに当て、途中に / の無いパスはどの深さにも当てる。ディレクトリの名前は、
 * その下のファイルにも当たる。最後の段に * か ? を書いたパスは、その段の名前にだけ当たる。
 */
export function codeownersPattern(path: string): RegExp {
  const directory = path.endsWith("/");
  let body = path.replace(/\/+$/, "");
  const anchored = body.startsWith("/") || body.includes("/");
  body = body.replace(/^\//, "");
  const glob = anchored ? body : `**/${body}`;
  const self = globPattern(glob).source.slice(1, -1);
  const below = globPattern(`${glob}/**`).source.slice(1, -1);
  // 最後の段に * か ? があれば、当たるのはその段の名前だけで、その下には当てない。CODEOWNERS の docs/* は docs/a/b.md に当たらない。
  const last = body.split("/").at(-1) ?? "";
  if (!directory && /[*?]/.test(last) && !last.includes("**")) return new RegExp(`^${self}$`);
  return new RegExp(directory ? `^${below}$` : `^(?:${self}|${below})$`);
}

/** PR が変えたファイルのうち、固定層が人間の承認を求めるもの。 */
export function needsHumanReview(rules: FixedLayerRules, repo: string, files: readonly string[]): string[] {
  const patterns = (rules.humanReview ?? []).filter((r) => r.repo === repo).flatMap((r) => r.paths.map(codeownersPattern));
  return files.filter((file) => patterns.some((p) => p.test(file)));
}

export const isStopped = (rules: FixedLayerRules, loop: Loop): boolean => rules.stop.all || rules.stop[loop] === true;

/** 役割が動くループ。停止スイッチは、このループか all で止まる。 */
export const loopOf = (role: string): Loop => (role === "outer" ? "outer" : role === "meta" ? "meta" : role === "secretary" ? "secretary" : "inner");

/**
 * 固定層の版の印。読んだ規則と信頼ポリシーの文字列の hash で、session と監査の記録に残す。rules.json の version は人が書く
 * もので、書き換え忘れると別の決まりが同じ版を名乗るので、中身から決める。
 */
export function fixedLayerVersion(rulesText: string, policyText: string): string {
  return createHash("sha256").update(rulesText).update("\0").update(policyText).digest("hex").slice(0, 16);
}

/** 固定層の JSON を読む。schema は CUE で検証済みだが、harness も最低限の形を確かめてから使う。 */
export function parseFixedLayerRules(text: string): FixedLayerRules {
  const value = JSON.parse(text) as Partial<FixedLayerRules>;
  const required = ["version", "allowlist", "budgets", "wip", "kpi", "judge", "ci", "schedule", "stop", "candidateKinds"] as const;
  for (const key of required) {
    if (value[key] === undefined) throw new Error(`fixed layer rules lack ${key}`);
  }
  const rules = value as FixedLayerRules;
  if (!(rules.judge.threshold > 0 && rules.judge.threshold <= 1)) throw new Error("judge.threshold must be in (0, 1]");
  if (!(rules.wip.maxRunningTasks >= 1)) throw new Error("wip.maxRunningTasks must be at least 1");
  // 断る一覧の書き損じを黙って空とみなすと、断ったつもりのものが動く。形の違う値があれば読まない。
  if (rules.denylist !== undefined) {
    for (const [key, pattern] of Object.entries(DENYLIST_PATTERNS) as [keyof Denylist, RegExp][]) {
      const list = rules.denylist[key];
      if (list === undefined) continue;
      if (!Array.isArray(list)) throw new Error(`denylist.${key} must be a list`);
      for (const item of list) if (typeof item !== "string" || !pattern.test(item)) throw new Error(`denylist.${key} has a malformed entry ${String(item).slice(0, 80)}`);
    }
  }
  // secretary に話せる人の書き損じを読み流すと、思っていない ServiceAccount がその人の記憶に届く。形の違う値があれば読まない。
  if (rules.secretary !== undefined) {
    if (!Array.isArray(rules.secretary.people)) throw new Error("secretary.people must be a list");
    const seen = new Set<string>();
    for (const person of rules.secretary.people as readonly { readonly github?: unknown }[]) {
      if (typeof person?.github !== "string" || !/^[A-Za-z0-9-]+$/.test(person.github)) throw new Error("secretary.people has a malformed github login");
      // ServiceAccount の名前は小文字なので、大文字小文字だけが違う二人は同じ ServiceAccount になる。
      if (seen.has(person.github.toLowerCase())) throw new Error(`secretary.people names ${person.github} twice`);
      seen.add(person.github.toLowerCase());
    }
    // 上限の書き損じを読み流すと、NaN との比べがいつも偽になり、上限が効かない。
    for (const key of ["maxSchedules", "maxRequestsPerDay"] as const) {
      const value: unknown = rules.secretary[key];
      if (value !== undefined && (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 200)) throw new Error(`secretary.${key} must be an integer from 1 to 200`);
    }
  }
  const scaling = rules.scaling;
  if (scaling !== undefined) {
    for (const [model, limit] of Object.entries(scaling.models)) {
      if (!(limit.tpm > 0 && limit.concurrency >= 1)) throw new Error(`scaling.models.${model} needs a tpm above 0 and a concurrency of at least 1`);
    }
    if (!(scaling.sandboxes >= 0)) throw new Error("scaling.sandboxes must not be negative");
    if (!(scaling.connectionShare > 0 && scaling.connectionShare <= 1)) throw new Error("scaling.connectionShare must be in (0, 1]");
    if (!(scaling.headroom > 0 && scaling.headroom <= 1)) throw new Error("scaling.headroom must be in (0, 1]");
    if (!(scaling.tpmPerSession > 0)) throw new Error("scaling.tpmPerSession must be above 0");
    // 評価の分も本番の分も、TPM と同時の数が一つ以上になる割合だけを受ける。どちらかが 0 になると、丸めのせいで足して上限を
    // 越えるか、評価の Job が一つも呼べなくなる。評価を止めるのは停止スイッチで、割合ではない。
    const share = scaling.evaluationShare ?? DEFAULT_EVALUATION_SHARE;
    if (!(share > 0 && share < 1)) throw new Error("scaling.evaluationShare must be in (0, 1)");
    for (const [model, limit] of Object.entries(scaling.models)) {
      const evaluation = evaluationPart(limit, share);
      if (evaluation.tpm < 1 || evaluation.concurrency < 1 || limit.tpm - evaluation.tpm < 1 || limit.concurrency - evaluation.concurrency < 1) {
        throw new Error(`scaling.models.${model} cannot be split by evaluationShare ${share}: both production and evaluation need at least 1 TPM and 1 concurrent call`);
      }
    }
    // builder の分とほかの役割の分も、どちらも一つ以上になる割合だけを受ける。
    const builderShare = scaling.builderShare ?? DEFAULT_BUILDER_SHARE;
    if (!(builderShare > 0 && builderShare < 1)) throw new Error("scaling.builderShare must be in (0, 1)");
    // sandbox の数も、分けた両側が既定の Pod 一つ分を持つ数だけを受ける。KEDA は sandbox の分を Pod の同時の数で割るので、どちらかが
    // 足りないと、その側の sandbox を使う役割は仕事があっても 0 のまま起きず、誤りも出ない。
    if (scaling.sandboxes > 0) {
      const builderSandboxes = Math.floor(scaling.sandboxes * builderShare);
      const rest = Math.floor(scaling.sandboxes * (1 - builderShare));
      if (builderSandboxes < DEFAULT_POD_CAPACITY || rest < DEFAULT_POD_CAPACITY) {
        throw new Error(`scaling.sandboxes ${scaling.sandboxes} split by builderShare ${builderShare} gives ${builderSandboxes} and ${rest}; each side needs at least ${DEFAULT_POD_CAPACITY}, one Pod's worth`);
      }
    }
    for (const model of Object.keys(scaling.models)) {
      const parts = (["production", "evaluation"] as const).flatMap((budget) => [modelLimitsFor(scaling, budget, "builder")[model]!, modelLimitsFor(scaling, budget, "pm")[model]!]);
      if (parts.some((p) => p.tpm < 1 || p.concurrency < 1)) {
        throw new Error(`scaling.models.${model} cannot be split by builderShare ${builderShare}: the builder and the other roles need at least 1 TPM and 1 concurrent call`);
      }
    }
  }
  // 同じ process で動く役割のコードが、読んだ決まりの停止スイッチや予算を書き換えて、ほかの確かめを欺けないようにする。
  return deepFreeze(rules);
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const inner of Object.values(value)) deepFreeze(inner);
  }
  return value;
}
