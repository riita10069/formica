import type { Bus, CorrelationStore, FixedLayerRules, EventStore, FormicaEvent, ObjectStore, ReactionStore, SessionDirectory } from "@formica/core";
import { textOf } from "@formica/core";
import { viewForAgent, type TrustPolicy } from "@formica/policy";
import { colleagueSession } from "./colleague.ts";
import { githubLogin, noticeRoles, noticeText, roleOfLogin, type RoleLogins } from "./notices.ts";
import { CiFinished } from "./signals.ts";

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

/** CI の結果を待つ鍵は commit の SHA で作る。PR の番号は作るまで分からず、作る前に登録しないと結果を取りこぼす。 */
export const ciKey = (repo: string, sha: string): string => `ci:${repo}@${sha}`;
export const prKey = (repo: string, pullRequest: number): string => `pr:${repo}#${pullRequest}`;
/** formica の PR が閉じようとした Issue。publisher が PR を作るときに記録し、コメントしてよい元の Issue かを確かめるのに使う。 */
export const originKey = (repo: string, issue: number): string => `origin:${repo}#${issue}`;

export interface InboxOptions {
  readonly bus: Bus;
  readonly objects: ObjectStore;
  readonly directory: SessionDirectory;
  readonly events: EventStore;
  readonly reactions: ReactionStore;
  readonly correlations: CorrelationStore;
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
    const { directory, correlations } = this.#options;
    const { repo, commit } = event.refs;
    if (event.type.startsWith("github.check_suite.") && repo !== undefined && commit !== undefined) {
      // 固定層が CI と決めた App の check suite だけを CI の結果にする。ほかの App が先に成功を返しても merge へ進めない。
      const app = event.refs.ciApp;
      if (typeof app !== "string" || !(this.#options.ciApps?.() ?? []).includes(app)) return;
      const waiting = await correlations.find(ciKey(repo, commit));
      if (waiting !== undefined) {
        const conclusion = event.type.endsWith(".success") ? "success" : event.type.endsWith(".cancelled") ? "cancelled" : "failure";
        await directory.send(`event:${event.id}`, waiting.sessionId, {
          kind: "signal",
          taskId: waiting.taskId,
          signal: CiFinished.name,
          key: waiting.signalKey,
          value: { conclusion },
        });
      }
      await this.#notify(event);
      return;
    }
    await this.#options.events.put(event);
    const logins = this.#options.logins?.() ?? {};
    // 役割の発言は、Outer Loop が読む人の反応に数えない。
    if (isReaction(event) && roleOfLogin(logins, githubLogin(event)) === undefined) await this.#options.reactions.record(event);
    if (event.source === "github") return this.#notify(event);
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
    const roles = noticeRoles(event, this.#options.logins?.() ?? {}, this.#options.ciApps?.() ?? []);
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
