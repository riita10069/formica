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
  readonly stop: { readonly all: boolean; readonly inner: boolean; readonly outer: boolean; readonly meta: boolean };
  /** 送信元ごとに作ってよい候補の種類。Cedar のポリシーと同じ内容を、triage の prompt に見せるために持つ。 */
  readonly candidateKinds: {
    readonly trustedPerson: readonly CandidateKind[];
    readonly system: readonly CandidateKind[];
  };
}

export type Loop = "inner" | "outer" | "meta";

export const isStopped = (rules: FixedLayerRules, loop: Loop): boolean => rules.stop.all || rules.stop[loop];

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
