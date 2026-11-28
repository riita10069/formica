import type { EventSource } from "./events.ts";

/**
 * task の候補の種類。formica はコーディングだけでなく、調査、運用、文書、調整を含むあらゆる task を受け持つ。
 * 送信元ごとに作ってよい種類は信頼ポリシーが決める。
 */
export const CANDIDATE_KINDS = ["feature", "fix", "investigation", "ops", "docs", "coordination"] as const;
export type CandidateKind = (typeof CANDIDATE_KINDS)[number];

export interface TaskCandidate {
  /** 同じ障害をまとめた候補が同じキーを持つ。PM への submit の requestId になる。 */
  readonly key: string;
  readonly kind: CandidateKind;
  readonly title: string;
  /** triage が書いた要約。信頼しない送信者の文章は含まない。 */
  readonly summary: string;
  readonly sourceEvents: readonly { readonly id: string; readonly source: EventSource }[];
  readonly repo?: string;
  readonly issue?: number;
  readonly thread?: { readonly channel: string; readonly ts: string };
  /** Sentry の issue や alarm の障害から作った候補なら、その障害。終わった項目を再発として開き直すのは、これがあるときだけ。 */
  readonly incident?: string;
  /** 候補のイベントが指す障害のすべて。Sentry と alarm を一つにまとめた候補なら両方。どれかが再発したら開き直す。 */
  readonly incidents?: readonly string[];
}

export const isCandidateKind = (value: string): value is CandidateKind =>
  (CANDIDATE_KINDS as readonly string[]).includes(value);
