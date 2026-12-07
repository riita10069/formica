import type { Bus, FixedLayerRules, EventStore, FormicaEvent, ObjectStore, ReactionStore, SessionDirectory } from "@formica/core";
import { textOf } from "@formica/core";
import { viewForAgent, type TrustPolicy } from "@formica/policy";
import { colleagueSession } from "./colleague.ts";
import { githubLogin, noticeRoles, noticeText, roleOfLogin, type RoleLogins } from "./notices.ts";

/** Outer Loop が読む反応の種類。PR のレビューは merge を止める関門ではなく、merge のあとでも読む反応として扱う。 */
const REACTIONS = [
  /^github\.pull_request\.(closed|reverted|reopened)$/,
  /^github\.pull_request_review\./,
  /^github\.pr_comment\./,
  /^github\.issues\.reopened$/,
  /^slack\.reaction\./,
  /^slack\.thread_reply$/,
  /^sentry\./,
  /^cloudwatch\.alarm\./,
];

export const isReaction = (event: FormicaEvent): boolean => REACTIONS.some((pattern) => pattern.test(event.type));

/** triage が障害として読む GitHub のイベントの種類。 */
const TRIAGED_GITHUB = ["github.security_alert.", "github.ci.failed", "github.dependabot_pr.opened"];

export interface InboxOptions {
  readonly bus: Bus;
  readonly objects: ObjectStore;
  readonly directory: SessionDirectory;
  readonly events: EventStore;
  readonly reactions: ReactionStore;
  readonly policy: () => TrustPolicy;
  readonly triageSessionId: string;
  /** KPI の alarm の知らせを受ける PM の session と、固定層の KPI。 */
  readonly pmSessionId?: string;
  /** CI の結果として数える GitHub App。 */
  readonly ciApps?: () => readonly string[];
  /** 役割の GitHub App の login。知らせる先を決め、役割の発言を Outer Loop の反応に数えない。 */
  readonly logins?: () => RoleLogins;
  readonly kpis?: () => FixedLayerRules["kpi"];
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

/**
 * inbox。バスから受けたイベントを、人間が受ける通知と同じく、役割の会話に知らせとして届ける。GitHub の動きは役割ごとに受ける
 * ものを決めて知らせ、Sentry と CloudWatch と Slack は triage に渡し、KPI の変化は PM に渡す。requestId に送信元のイベント ID を
 * 使うので、同じイベントは二度処理されない。本文は信頼ポリシーで見せるものを決めてから渡し、信頼しない送信者の文章は会話に
 * 入らない。GitHub の知らせには本文を載せず、役割が github_read で信頼ポリシーを通して読む。
 */
export class Inbox {
  readonly #options: InboxOptions;

  constructor(options: InboxOptions) {
    this.#options = options;
  }

  async pump(max = 10, waitMs = 1_000): Promise<number> {
    const deliveries = await this.#options.bus.receive(max, waitMs);
    let failed = 0;
    for (const delivery of deliveries) {
      try {
        await this.#route(delivery.event);
        await delivery.ack();
      } catch (error) {
        failed++;
        this.#options.log?.("inbox could not route an event", { id: delivery.event.id, error: String(error) });
        await delivery.retry();
      }
    }
    // 振り分けに失敗したら投げて、呼び手に間を空けさせる。データベースが落ちている間に、受けては返すを繰り返さない。
    if (failed > 0) throw new Error(`${failed} of ${deliveries.length} events could not be routed`);
    return deliveries.length;
  }

  async #route(event: FormicaEvent): Promise<void> {
    const { directory } = this.#options;
    if (event.type.startsWith("github.check_suite.")) {
      // CI の結果は記録せず、formica/ の branch の持ち主の builder に知らせるだけにする。builder と Meta は結果を GitHub で読む。
      await this.#notify(event);
      return;
    }
    // CI として数えるのは固定層が決めた App の suite だけ。ほかの App の check suite は、誰でも App を作って入れられる。記録する前に
    // 落とし、triage が open_incident_issue にそのイベントを渡せないようにする。
    if (event.type === "github.ci.failed" && !(this.#options.ciApps?.() ?? []).includes(String(event.refs.ciApp))) return;
    await this.#options.events.put(event);
    const logins = this.#options.logins?.() ?? {};
    // 役割の発言は、Outer Loop が読む人の反応に数えない。
    if (isReaction(event) && roleOfLogin(logins, githubLogin(event)) === undefined) await this.#options.reactions.record(event);
    // GitHub の security の alert、既定のブランチの CI の失敗、Dependabot の version update の PR は、Sentry の障害と同じく triage が
    // 最初に読み、Issue にする。ほかの GitHub の動きは知らせにする。
    if (event.source === "github" && !TRIAGED_GITHUB.some((prefix) => event.type.startsWith(prefix))) return this.#notify(event);
    const kpi = event.source === "cloudwatch" && event.refs.alarm !== undefined ? this.#options.kpis?.().find((k) => k.alarm === event.refs.alarm) : undefined;
    if (kpi !== undefined && this.#options.pmSessionId !== undefined) {
      // KPI の変化は障害ではないので triage に回さず、PM を起こして計画を見直させる。渡すのは alarm の状態だけで、文章は渡さない。
      const state = event.type.slice("cloudwatch.alarm.".length);
      await directory.send(`kpi:${event.id}`, this.#options.pmSessionId, {
        kind: "submit",
        requestId: `kpi:${event.id}`,
        content: `The KPI ${kpi.name} (target ${kpi.target} ${kpi.unit}) changed: its alarm ${String(event.refs.alarm)} is now ${state}. Review the plan and the backlog against the vision and the KPIs.`,
        entry: { kind: "formica.kpi-changed", data: { kpi: kpi.name, alarm: String(event.refs.alarm), state } },
      });
      return;
    }
    // GitHub のほかの外の出来事は、triage が最初に読む。
    const body = event.bodyRef === undefined ? undefined : textOf(await this.#options.objects.get(event.bodyRef));
    const view = viewForAgent(this.#options.policy(), event, body);
    await directory.send(`event:${event.id}`, this.#options.triageSessionId, {
      kind: "submit",
      requestId: event.id,
      content: view.text,
      entry: {
        kind: "formica.event",
        data: { id: event.id, source: event.source, type: event.type, exposure: view.exposure, refs: event.refs as Record<string, string | number> },
      },
    });
  }

  /** GitHub の動きを、受ける役割の会話に知らせる。同じイベントの知らせは、役割ごとに一度しか入らない。 */
  async #notify(event: FormicaEvent): Promise<void> {
    const policy = this.#options.policy();
    const roles = noticeRoles(event, this.#options.logins?.() ?? {}, this.#options.ciApps?.() ?? [], (actor) => policy.isTrusted(actor));
    for (const role of roles) {
      await this.#options.directory.send(`notice:${event.id}:${role}`, colleagueSession(role), {
        kind: "submit",
        requestId: `notice:${event.id}`,
        content: noticeText(event),
        entry: { kind: "formica.notice", data: { id: event.id, type: event.type, refs: event.refs as Record<string, string | number> } },
      });
    }
  }
}
