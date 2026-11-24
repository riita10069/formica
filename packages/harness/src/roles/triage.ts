import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import { CANDIDATE_KINDS, type FormicaEvent, type TaskCandidate } from "@formica/core";
import type { TrustPolicy } from "@formica/policy";
import { createContextExtension } from "../extensions/context.ts";
import type { RoleRuntime } from "../worker.ts";
import { asSession, openRole, type RoleDeps } from "./common.ts";

const text = (value: string) => [{ type: "text" as const, text: value }];

const incidentOf = (events: readonly FormicaEvent[]): string | undefined =>
  events
    .map((e) => e.refs.incident)
    .filter((i): i is string => i !== undefined)
    .sort()[0];

/** 同じ障害のイベントは同じ鍵にする。Sentry の issue と alarm は incident、Issue はリポジトリと番号。 */
export function candidateKey(events: readonly FormicaEvent[], proposed: string | undefined): string {
  // モデルが並べた順に左右されないよう、障害の鍵は並べ替えて最初のものにする。同じ組のイベントは、どう並べても同じ鍵になる。
  const incident = incidentOf(events);
  if (incident !== undefined) return incident;
  // Issue の参照があれば、モデルの決めた鍵より先に使う。同じ Issue の仕事は、だれが数えても同じ鍵になる。
  const withIssue = events.find((e) => e.refs.repo !== undefined && e.refs.issue !== undefined);
  if (withIssue !== undefined) return `${withIssue.refs.repo}#${withIssue.refs.issue}`;
  // スレッドもイベントから決まるので、モデルの決めた鍵より先に使う。モデルが鍵を選べると、別の項目の鍵を名乗れる。
  const thread = events.find((e) => e.source === "slack" && e.refs.channel !== undefined && e.refs.thread !== undefined);
  if (thread !== undefined) return `slack:${thread.refs.channel}:${thread.refs.thread}`;
  if (proposed !== undefined && proposed !== "") return `proposed:${proposed}`;
  return events[0]!.id;
}

/** triage が返信してよいスレッドか。信頼する人が formica を名指したスレッドだけを、formica が関わったスレッドとみなす。 */
export const mentionedByTrusted = (event: FormicaEvent, isTrusted: (actor: FormicaEvent["actor"]) => boolean): boolean =>
  event.type === "slack.app_mention" && isTrusted(event.actor);

/**
 * モデルが並べたイベントのうち、その種類の候補を作ってよい送り手のものだけで候補を組み立てる。一つも無ければ理由を返す。
 * 信頼しない人のイベントを許されたイベントと一緒に並べても、その鍵や参照は候補に入らない。
 */
export function candidateFrom(
  policy: Pick<TrustPolicy, "authorizeCandidate">,
  found: readonly FormicaEvent[],
  args: { readonly kind: TaskCandidate["kind"]; readonly title: string; readonly summary: string; readonly key?: string | undefined },
): TaskCandidate | string {
  const allowed = found.filter((e) => policy.authorizeCandidate(e.actor, args.kind, (e.labels ?? []).map((l) => l.by)).allowed);
  if (allowed.length === 0) return `No sender of these events may create a ${args.kind} candidate.`;
  return buildCandidate(allowed, args);
}

/**
 * 候補を組み立てる。鍵と参照は、候補を作ってよい送り手のイベントからだけ取る。信頼しない人の Issue やスレッドを、
 * 許されたイベントと一緒に渡して候補に紛れ込ませないようにする。
 */
export function buildCandidate(
  allowed: readonly FormicaEvent[],
  args: { readonly kind: TaskCandidate["kind"]; readonly title: string; readonly summary: string; readonly key?: string | undefined },
): TaskCandidate {
  // repo と issue は同じイベントから取る。別々のイベントから取ると、別のリポジトリの番号と組み合わさる。
  const withIssue = allowed.find((e) => e.refs.repo !== undefined && e.refs.issue !== undefined);
  const repo = withIssue?.refs.repo ?? allowed.find((e) => e.refs.repo !== undefined)?.refs.repo;
  const issue = withIssue?.refs.issue;
  const incident = incidentOf(allowed);
  const thread = allowed.find((e) => e.source === "slack" && e.refs.channel !== undefined && e.refs.thread !== undefined);
  return {
    key: candidateKey(allowed, args.key),
    kind: args.kind,
    title: args.title,
    summary: args.summary,
    sourceEvents: allowed.map((e) => ({ id: e.id, source: e.source })),
    ...(repo === undefined ? {} : { repo }),
    ...(issue === undefined ? {} : { issue }),
    ...(thread === undefined ? {} : { thread: { channel: thread.refs.channel!, ts: thread.refs.thread! } }),
    ...(incident === undefined ? {} : { incident, incidents: [...new Set(allowed.map((e) => e.refs.incident).filter((i): i is string => i !== undefined))].sort() }),
  };
}

/**
 * triage の役割。常駐する会話で、小さいモデルで動き、acp-kernel で畳み続ける。イベントの重複を除き、同じ障害のイベントを
 * 一つの候補にまとめて PM に送る。送信元ごとに作ってよい候補の種類は Cedar のポリシーで確かめ、モデルの判断に任せない。
 */
export function triageRole(deps: RoleDeps): RoleRuntime {
  return {
    role: "triage",
    async open(session, context: Context) {
      const events = deps.events;
      if (events === undefined) throw new Error("triage needs the event store");
      const propose = defineTool({
        name: "propose_candidate",
        description:
          "Propose a task candidate to the PM from one or more events about the same thing. kind must be one the senders may create.",
        parameters: obj({
          kind: oneOf(CANDIDATE_KINDS),
          title: str({ minLength: 1, maxLength: 200 }),
          summary: str({ minLength: 1, maxLength: 4000 }),
          eventIds: arr(str(), { minItems: 1 }),
          key: opt(str()),
        }),
        execute: async (args) => {
          const found: FormicaEvent[] = [];
          for (const id of args.eventIds) {
            const event = await events.get(id);
            if (event === undefined) return { output: text(`Unknown event ${id}`), isError: true };
            found.push(event);
          }
          const candidate = candidateFrom(deps.policy(), found, args);
          if (typeof candidate === "string") return { output: text(candidate), isError: true };
          const key = candidate.key;
          // 同じイベントからの同じ候補は同じ requestId になり、PM の会話には一度しか入らない。同じ障害でも、新しいイベントが
          // 来れば別の知らせになるので、直したあとに再発したことは PM に届く。
          const digest = createHash("sha256").update([...args.eventIds].sort().join("\n")).digest("hex").slice(0, 16);
          await session.services.directory.send(`candidate:${key}:${digest}`, deps.sessions.pm, {
            kind: "submit",
            requestId: `candidate:${key}:${digest}`,
            content: `New ${args.kind} candidate ${key}: ${args.title}\n${args.summary}`,
            entry: { kind: "formica.candidate", data: candidate as never },
          });
          return { output: text(`Sent candidate ${key} to the PM.`) };
        },
      });
      const reply = defineTool({
        name: "slack_reply",
        description: "Reply in the Slack thread where a trusted person mentioned formica, for example to acknowledge a report.",
        parameters: obj({ eventId: str(), text: str({ minLength: 1, maxLength: 3000 }) }),
        execute: async (args) => {
          const event = await events.get(args.eventId);
          if (event?.source !== "slack" || event.refs.channel === undefined || event.refs.thread === undefined) {
            return { output: text("That event is not a Slack message"), isError: true };
          }
          const decision = deps.policy().authorizeOutput({
            role: "triage",
            action: "slack_post",
            channel: event.refs.channel,
            // 信頼する人が formica を名指したスレッドだけを、formica が関わったスレッドとして扱う。チャンネルの
            // ほかの発言のスレッドに、呼ばれていない formica が割り込まないようにする。
            involvedThread: mentionedByTrusted(event, (actor) => deps.policy().isTrusted(actor)),
            weeklyProgress: false,
            consultation: false,
          });
          if (!decision.allowed) return { output: text("The trust policy does not allow a reply in that thread"), isError: true };
          if (deps.slack === undefined) return { output: text("Slack is not configured"), isError: true };
          await deps.slack.postMessage({ channel: event.refs.channel, text: args.text, thread_ts: event.refs.thread });
          return { output: text("Replied.") };
        },
      });
      const opened = await openRole(
        session,
        deps,
        {
          role: "triage",
          loop: "inner",
          defaultMode: "light",
          extensions: [
            defineExtension({ name: "formica.triage", tools: [propose, reply] }),
            createContextExtension({ contextWindow: deps.contextWindow ?? 200_000 }),
          ],
          ...(deps.smallModel === undefined ? {} : { model: deps.smallModel }),
          maxTurns: 20,
        },
        context,
      );
      return asSession(opened);
    },
  };
}
