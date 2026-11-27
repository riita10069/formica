import type { Notice } from "./notices.ts";
// formica が Temporal に置く名前。workflow のコードからも読むので、Node の module には頼らない。

/** 役割ごとの Temporal の namespace。役割の worker は自分の namespace にだけ権限を持つ。 */
export const namespaceOf = (role: string, prefix = "formica"): string => `${prefix}-${role}`;

/** 役割の session を動かす activity の task queue。KEDA はこの queue の滞留で役割の Pod を増やす。 */
export const taskQueueOf = (role: string): string => `formica-${role}`;

/**
 * workflow と制御の activity の task queue。常に動く dispatcher の Pod が受けるので、役割の Pod が 0 でも workflow は進み、
 * 期限の知らせや定期実行の知らせも Aurora の mailbox に届く。
 */
export const controlQueueOf = (role: string): string => `formica-${role}-control`;

/** session の workflow の ID。session の ID と同じにして、同じ session の workflow を一つに保つ。 */
export const workflowIdOf = (sessionId: string): string => `session:${sessionId}`;

export const SIGNALS = { work: "work", pause: "pause", resume: "resume", stop: "stop" } as const;
export const QUERIES = { state: "state" } as const;

/** 横断で探すための検索の属性。namespace に Keyword として登録する。 */
export const SEARCH_ATTRIBUTES = {
  role: "FormicaRole",
  session: "FormicaSession",
  state: "FormicaState",
  repo: "FormicaRepo",
} as const;

/**
 * session の workflow の状態。queued は drive の activity を出したあとで、worker が動かしている間も、配られるのを待つ間も
 * これになる。workflow は activity が始まったことを知らないので、動いているかどうかは見張りが activity の heartbeat で分ける。
 */
export type SessionState = "waiting" | "queued" | "paused" | "stopped";

/** priorityKey。小さいほど先に配る。人間との協働はすぐに、Issue の実装はその次、評価と整理は空いたときに。 */
export const PRIORITY = { realtime: 1, work: 3, batch: 5 } as const;

/**
 * 作業の session の名前は <role>-<owner と repo を - でつないだもの>-<Issue>-<task> の形。owner と repo の境は名前からは決まら
 * ない (aws-samples/foo と aws/samples-foo は同じ名前になる) ので、allowlist のリポジトリのうち名前に合うものを選ぶ。合うものが
 * 一つでなければ undefined を返す。
 */
export function repoOfDesk(sessionId: string, repos: readonly string[]): { repo: string; issue: number } | undefined {
  const match = /^[a-z]+-(.+)-(\d+)-\d+$/.exec(sessionId);
  if (match === null) return undefined;
  const found = repos.filter((repo) => repo.replace(/[^\w.-]+/g, "-") === match[1]);
  return found.length === 1 ? { repo: found[0]!, issue: Number(match[2]) } : undefined;
}

/** session の ID と、dispatcher が allowlist から決めた作業の session のリポジトリから、配る優先度と公平に分ける鍵を決める。 */
export function dispatchOf(role: string, sessionId: string, repo?: string): { priorityKey: number; fairnessKey: string } {
  const batch = ["outer", "meta", "scorer"].includes(role) || sessionId.startsWith("evaluation-") || sessionId.startsWith("replay-");
  const priorityKey = batch ? PRIORITY.batch : sessionId === role ? PRIORITY.realtime : PRIORITY.work;
  // リポジトリごとに公平に配る。リポジトリの分からない session は役割で一つにまとめる。
  return { priorityKey, fairnessKey: repo ?? role };
}

/** session を動かす activity の入力と結果。 */
export interface DriveInput {
  readonly sessionId: string;
  readonly role: string;
}

export interface DriveResult {
  /** session に仕事が無くなって手放したか、session が閉じたか、縮める Pod が閉じて手放したか。 */
  readonly outcome: "idle" | "closed" | "busy" | "handed-off";
}

/** 制御の activity。dispatcher の Pod が、役割の session の mailbox に知らせを書く。 */
export interface ControlActivities {
  /** 新しく書けば sent、同じ知らせがもう届いていれば duplicate。 */
  notify(input: { readonly sessionId: string; readonly requestId: string; readonly notice: Notice | undefined }): Promise<"sent" | "duplicate">;
  /**
   * session の workflow が、運用者に止められたか落ちて閉じる前に、Aurora の session に始め直さない印を付ける。印は Aurora に残るので、
   * Temporal の履歴の保持期間を過ぎて閉じた workflow の記録が消えても、dispatcher が新しい run で動かし直さない。止めている
   * 間も印を付け、続けるときに parked を false にして外す。
   */
  park(input: { readonly sessionId: string; readonly parked?: boolean }): Promise<void>;
}
