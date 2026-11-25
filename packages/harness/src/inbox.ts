import type { Bus, CorrelationStore, FixedLayerRules, EventStore, FormicaEvent, ObjectStore, ReactionStore, SessionDirectory } from "@formica/core";
import { textOf } from "@formica/core";
import { viewForAgent, type TrustPolicy } from "@formica/policy";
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
  readonly kpis?: () => FixedLayerRules["kpi"];
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

/**
 * inbox。バスから受けたイベントを triage の会話に渡す。requestId に送信元のイベント ID を使うので、
 * 同じイベントは二度処理されない。本文は信頼ポリシーで見せるものを決めてから渡し、信頼しない送信者の文章は会話に入らない。
 * CI の結果は PR を待っている task に signal で届け、閉じられた PR はその task を持つ PM に知らせる。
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
    const { repo, pullRequest, commit } = event.refs;
    if (event.type.startsWith("github.check_suite.") && repo !== undefined && commit !== undefined) {
      // 固定層が CI と決めた App の check suite だけを CI の結果にする。ほかの App が先に成功を返しても merge へ進めない。
      const app = event.refs.ciApp;
      if (typeof app !== "string" || !(this.#options.ciApps?.() ?? []).includes(app)) return;
      const waiting = await correlations.find(ciKey(repo, commit));
      if (waiting === undefined) return;
      const conclusion = event.type.endsWith(".success") ? "success" : event.type.endsWith(".cancelled") ? "cancelled" : "failure";
      await directory.send(`event:${event.id}`, waiting.sessionId, {
        kind: "signal",
        taskId: waiting.taskId,
        signal: CiFinished.name,
        key: waiting.signalKey,
        value: { conclusion },
      });
      return;
    }
    await this.#options.events.put(event);
    if (isReaction(event)) await this.#options.reactions.record(event);
    // PR を閉じたことを改善の入力にするのは、信頼する人が閉じたときだけ。書き込めるだけの協力者や stale bot が閉じても、走って
    // いる task を戻して実装をやり直させない。
    if (
      (event.type === "github.pull_request.closed" || event.type === "github.pull_request.reverted") &&
      repo !== undefined &&
      pullRequest !== undefined &&
      this.#options.policy().isTrusted(event.actor)
    ) {
      const owner = await correlations.find(prKey(repo, pullRequest));
      // 改善待ちにするのは、PM の Inner Loop の task の PR だけ。Meta の PR を閉じた知らせを Meta の会話に入れると、週の予定の外で
      // 重い sandbox を持つ改善の run が始まる。Meta は閉じた PR を反応として読む。
      if (owner !== undefined && owner.sessionId === this.#options.pmSessionId) {
        // 人間は失敗した PR を直さずに閉じる。PM はその Issue を、改善された harness でもう一度実装する。
        await directory.send(`closed:${event.id}`, owner.sessionId, {
          kind: "submit",
          // reopen して閉じ直すたびに別の知らせになるよう、イベントの ID を入れる。
          requestId: `${event.type}:${repo}#${pullRequest}:${event.id}`,
          content: `The pull request ${repo}#${pullRequest} of task ${owner.taskId} was ${event.type.endsWith("reverted") ? "reverted" : "closed without merging"}. Its issue waits for a harness improvement and is then implemented again from scratch.`,
          entry: { kind: "formica.pr-closed", data: { repo, pullRequest, taskId: owner.taskId, closedAt: Date.parse(event.occurredAt) } },
        });
      }
    }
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
}
