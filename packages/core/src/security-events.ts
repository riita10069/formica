/**
 * 監査の記録に残す、境界の出来事の種類。境界の部品はここに挙げた種類だけを書き、運用者はこの一覧で記録を読む。部品ごとに、
 * どの種類を書くかを持ち、テストで実際に書くことを確かめる。書かなくなった種類が一覧に残ると、記録に出ないことを見落とす。
 */
export const SECURITY_EVENTS = {
  /** guard が Cedar の信頼ポリシーでツール呼び出しを通したか断ったか。 */
  tool_decision: { component: "guard", description: "the trust policy allowed or refused a tool call" },
  /** 認証の proxy が役割の代わりに GitHub か Slack に書いた。 */
  proxy_write: { component: "credential-proxy", description: "the credential proxy forwarded a write for a role" },
  /** 認証の proxy が書き込みを断った。役割の決まり、取り消し、許しの無い push、隔離した PR の auto-merge。 */
  proxy_refusal: { component: "credential-proxy", description: "the credential proxy refused a request" },
  /** 固定層の停止スイッチで、認証の proxy が書き込みを止めた。 */
  stop: { component: "credential-proxy", description: "the credential proxy stopped a write because the fixed layer's stop switch is on" },
  /** builder が Issue を持ち、その branch への push の許しを足した。 */
  grant: { component: "builder", description: "the builder was granted push to the branches of an issue it holds" },
  /** 許しを終えたか、人が session か役割を取り消した。 */
  revoke: { component: "builder", description: "a push grant ended, or a person revoked a session or a role" },
  /** 人が respond で session の始末をした。 */
  respond: { component: "respond", description: "a person contained a session with formica respond" },
} as const;

export type SecurityEventKind = keyof typeof SECURITY_EVENTS;
export type SecurityComponent = "guard" | "credential-proxy" | "builder" | "respond";

export const SECURITY_EVENT_KINDS = Object.keys(SECURITY_EVENTS) as SecurityEventKind[];

/** 部品が書く種類。revoke は builder が許しを終えるときのほか、respond も書く。 */
export const EMITTED_BY: Readonly<Record<SecurityComponent, readonly SecurityEventKind[]>> = {
  guard: ["tool_decision"],
  "credential-proxy": ["proxy_write", "proxy_refusal", "stop"],
  builder: ["grant", "revoke"],
  respond: ["respond", "revoke"],
};

/** 監査の記録の一行。 */
export interface AuditRecord {
  readonly sessionId?: string;
  readonly role: string;
  readonly kind: SecurityEventKind;
  readonly subject?: string;
  readonly detail?: Readonly<Record<string, unknown>>;
  readonly policyVersion?: string;
}

/** 監査の記録を書く口。境界の部品はこれだけを受け取り、記録の置き場を知らない。 */
export interface AuditSink {
  append(entry: AuditRecord): Promise<void>;
}

/** formica の隔離のラベル。人が respond で付け、付いた PR には誰も auto-merge を付けられない。 */
export const QUARANTINE_LABEL = "formica:quarantined";
