/** formica が見る外部サービス。connector はどの送信元のイベントもこの形にそろえてからバスに流す。 */
/** secretary は、secretary が話す場所で確かめた人の頼みを formica に渡すときの送信元。 */
export type EventSource = "slack" | "github" | "sentry" | "outlook" | "cloudwatch" | "aws" | "secretary";

/** イベントを起こした主体。人は GitHub の login か Slack の user ID で識別し、システムは名前だけを持つ。 */
export type Actor =
  | { readonly kind: "person"; readonly github?: string; readonly slack?: string }
  | {
      readonly kind: "system";
      /**
       * github-security は GitHub 自身が出す security の alert。github-ci は既定のブランチの CI の失敗、dependabot は Dependabot が
       * 開いた version update の PR。どれも App の書き込みと分け、信頼ポリシーで修正と調査の候補を作れる。
       */
      readonly name: "sentry" | "cloudwatch" | "github" | "github-security" | "github-ci" | "dependabot" | "aws-security" | "outlook" | "slack";
      /** GitHub の App や bot の login。formica 自身の発言を落とすのに使う。信頼は与えない。 */
      readonly login?: string;
    };

/** バスと Pi Durable には参照だけを流し、本文はオブジェクトストアに置く。signal の値は task の記録に入るため。 */
export interface FormicaEvent {
  /** 送信元が付けた ID から決まる。triage はこれを requestId にして同じイベントを二度処理しない。 */
  readonly id: string;
  readonly source: EventSource;
  /** 例えば github.issues.opened、slack.message、sentry.issue.created、cloudwatch.alarm.state_change。 */
  readonly type: string;
  readonly occurredAt: string;
  readonly actor: Actor;
  /** 本文のオブジェクトストアのキー。 */
  readonly bodyRef?: string;
  /** 同じ障害や同じスレッドを結ぶための手がかり。 */
  readonly refs: EventRefs;
  /** allowlist の人が付けたラベル。付けた人の ID も残し、信頼の判定に使う。 */
  readonly labels?: readonly { readonly name: string; readonly by: Actor }[];
}

export interface EventRefs {
  readonly repo?: string;
  readonly issue?: number;
  readonly pullRequest?: number;
  readonly commit?: string;
  readonly channel?: string;
  readonly thread?: string;
  readonly sentryIssue?: string;
  readonly alarm?: string;
  /** GitHub の security の alert。dependabot#3、code_scanning#12 のように、種類と番号で書く。 */
  readonly alert?: string;
  readonly mailbox?: string;
  /** Issue と PR を立てた人の login。役割は自分の PR の動きだけを知らせとして受ける。 */
  readonly author?: string;
  /** レビューを頼まれた人の login。judge は自分が頼まれた PR だけを知らせとして受ける。 */
  readonly reviewer?: string;
  /** PR と check suite の branch。builder は formica/ の branch の CI だけを知らせとして受ける。 */
  readonly branch?: string;
  /** check suite を出した GitHub App の slug。 */
  readonly ciApp?: string;
  /** check suite の ID。Actions の suite なら、triage がこれで workflow の run を引き、何で走ったかを確かめる。 */
  readonly checkSuite?: number;
  /** AWS のセキュリティの finding の ID。GuardDuty の finding の ID か、Security Hub の finding の Id。 */
  readonly finding?: string;
  /** finding を出した AWS のサービス。guardduty か securityhub。 */
  readonly findingSource?: string;
  /** 同じ障害を指すイベントに共通するキー。Sentry の fingerprint や alarm の名前から作る。 */
  readonly incident?: string;
  /** revert の知らせで、元の PR を戻した revert の PR の番号。revert した人は、戻した理由をこの PR の本文に書く。 */
  readonly revertPullRequest?: number;
}
