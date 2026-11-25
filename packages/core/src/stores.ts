import type { FormicaEvent } from "./events.ts";

/** 取り込んだイベントの索引。triage のツールが、候補の元になったイベントの送信元を確かめるのに使う。 */
export interface EventStore {
  put(event: FormicaEvent): Promise<void>;
  get(id: string): Promise<FormicaEvent | undefined>;
}

/**
 * Outer Loop が読む反応。閉じた PR のレビュー、revert、reopen、Slack の反応、merge 後の Sentry と alarm。
 * 文章は持たず、イベントと本文の参照だけを残す。読むときに信頼ポリシーで見せるものを決める。
 */
export interface ReactionStore {
  record(event: FormicaEvent): Promise<void>;
  /** at より後に記録した反応を、記録した順に limit 件ずつ返す。offset で続きを読む。 */
  /** at 以降、until を渡せばその前までに記録された反応。 */
  since(at: string, limit: number, offset?: number, until?: string): Promise<readonly FormicaEvent[]>;
}

/** 外の出来事を待っている task。CI の結果は、PR を待っている publisher の task に signal で届ける。 */
export interface CorrelationStore {
  expect(key: string, target: { readonly sessionId: string; readonly taskId: number; readonly signalKey: string }): Promise<void>;
  find(key: string): Promise<{ sessionId: string; taskId: number; signalKey: string } | undefined>;
}

/**
 * 評価される候補がモデルに使ったお金を、候補の手の届かない記録から数える。本番は Bedrock の呼び出しの記録で、ほかの
 * モデルの置き場に替えるときはここを差し替える。数えられないときは undefined を返し、呼び手は採らない。
 */
export interface UsageMeter {
  cost(window: { readonly from: number; readonly to: number }): Promise<number | undefined>;
}
