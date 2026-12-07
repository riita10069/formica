import type { JsonValue } from "./json.ts";

/**
 * formica の役割。役割ごとに Deployment と IAM role を分けるので、会話はその役割の Pod でしか動かない。
 * 同じ Pod に役割を同居させると、ツールの設定でしか権限を分けられないため。
 */
export const ROLES = [
  "triage",
  "pm",
  "qa",
  "planner",
  "builder",
  "judge",
  "outer",
  "meta",
  "secretary",
] as const;
export type Role = (typeof ROLES)[number];

/** session の持ち主。task が持つ session は、その task を止めると一緒に止まる。 */
export interface SessionOwner {
  readonly sessionId: string;
  readonly taskId: number;
}

export interface SessionInfo {
  readonly sessionId: string;
  readonly role: Role;
  readonly owner?: SessionOwner;
  readonly status: "open" | "closed";
}

/** session に届ける指示。人間が会話に書き込む口ではなく、formica の役割の間でだけ使う。 */
export type MailboxMessage =
  | {
      readonly kind: "submit";
      /** 同じ指示を二度届けても一度だけ会話に入るよう、submit の requestId にする。 */
      readonly requestId: string;
      readonly content: string;
      /** 会話に置く entry の種類。モデルに見えるのは content だけ。 */
      readonly entry?: { readonly kind: string; readonly data: JsonValue };
      /** 答えが出たら、この task の signal として返す。 */
      readonly replyTo?: { readonly sessionId: string; readonly taskId: number; readonly key: string };
      /** 前の run の覚え書きから新しい context で始める。Ralph の一件ごとの run に使う。 */
      readonly handoff?: string;
    }
  | {
      readonly kind: "signal";
      readonly taskId: number;
      readonly signal: string;
      readonly key: string;
      readonly value: JsonValue;
    }
  | { readonly kind: "abort"; readonly reason: string };

export interface PendingMessage {
  readonly id: string;
  readonly sessionId: string;
  readonly message: MailboxMessage;
  /** dead letter に移したが、依頼した task への返事を送り終えていない指示。 */
  readonly dead?: boolean;
}

/**
 * session の一覧と、session の間で指示を渡す mailbox。役割の違う会話は別の session、別の Pod にあるので、
 * task が planner や builder に仕事を渡すときも、返事を受け取るときも、ここを通す。
 */
export interface SessionDirectory {
  /** 同じ sessionId で二度呼んでも一つしか作らない。 */
  create(info: { readonly sessionId: string; readonly role: Role; readonly owner?: SessionOwner }): Promise<void>;
  get(sessionId: string): Promise<SessionInfo | undefined>;
  ownedBy(owner: SessionOwner): Promise<readonly SessionInfo[]>;
  close(sessionId: string): Promise<void>;
  /**
   * 同じ session に同じ id で二度送っても一度しか届かない。id は宛先の session ごとに数え、ほかの session に先に同じ id を
   * 取られて届かなくなることはない。
   */
  /** 実装は、新しく書いたかどうかを返してよい。呼ぶ側の多くは見ない。 */
  send(id: string, sessionId: string, message: MailboxMessage): Promise<unknown>;
  pending(sessionId: string, limit: number): Promise<readonly PendingMessage[]>;
  ack(message: Pick<PendingMessage, "id" | "sessionId">): Promise<void>;
  /**
   * 処理できなかった指示を数える。決まった回数を超えたら dead letter に移し、true を返す。待ちから外すのは、受け手が
   * 依頼した task への返事を送ってから ack したとき。後ろに並んだ指示を一つの壊れた指示が塞がないようにする。
   */
  fail(message: Pick<PendingMessage, "id" | "sessionId">, error: string): Promise<boolean>;
}
