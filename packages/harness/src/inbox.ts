import type { Bus, CorrelationStore, EventStore, FormicaEvent, ObjectStore, ReactionStore, SessionDirectory } from "@formica/core";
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

export interface InboxOptions {
  readonly bus: Bus;
  readonly objects: ObjectStore;
  readonly directory: SessionDirectory;
  readonly events: EventStore;
  readonly reactions: ReactionStore;
  readonly correlations: CorrelationStore;
  readonly policy: () => TrustPolicy;
  readonly triageSessionId: string;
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
    for (const delivery of deliveries) {
      try {
        await this.#route(delivery.event);
        await delivery.ack();
      } catch (error) {
        this.#options.log?.("inbox could not route an event", { id: delivery.event.id, error: String(error) });
        await delivery.retry();
      }
    }
    return deliveries.length;
  }

  async #route(event: FormicaEvent): Promise<void> {
    const { directory, correlations } = this.#options;
    const { repo, pullRequest, commit } = event.refs;
    if (event.type.startsWith("github.check_suite.") && repo !== undefined && commit !== undefined) {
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
    if ((event.type === "github.pull_request.closed" || event.type === "github.pull_request.reverted") && repo !== undefined && pullRequest !== undefined) {
      const owner = await correlations.find(prKey(repo, pullRequest));
      if (owner !== undefined) {
        // 人間は失敗した PR を直さずに閉じる。PM はその Issue を、改善された harness でもう一度実装する。
        await directory.send(`closed:${event.id}`, owner.sessionId, {
          kind: "submit",
          requestId: `${event.type}:${repo}#${pullRequest}`,
          content: `The pull request ${repo}#${pullRequest} of task ${owner.taskId} was ${event.type.endsWith("reverted") ? "reverted" : "closed without merging"}. Its issue waits for a harness improvement and is then implemented again from scratch.`,
          entry: { kind: "formica.pr-closed", data: { repo, pullRequest, taskId: owner.taskId } },
        });
      }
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
