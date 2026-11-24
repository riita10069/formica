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
  since(at: string, limit: number, offset?: number): Promise<readonly FormicaEvent[]>;
}

/** 外の出来事を待っている task。CI の結果は、PR を待っている publisher の task に signal で届ける。 */
export interface CorrelationStore {
  expect(key: string, target: { readonly sessionId: string; readonly taskId: number; readonly signalKey: string }): Promise<void>;
  find(key: string): Promise<{ sessionId: string; taskId: number; signalKey: string } | undefined>;
}
