import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineTask,
  SubmissionSettled,
  type ConversationId,
  type EntryRecord,
  type TaskId,
  type TaskRuntime,
} from "@earendil-works/pi-durable";
import type { MailboxMessage, Role, SessionDirectory } from "@formica/core";
import { RequestDoc, ResultDoc } from "./docs.ts";
import { withRetries } from "./phases.ts";
import { RemoteSettled } from "./signals.ts";

export interface RemoteReplyInput {
  readonly conversationId: number;
  readonly requestId: string;
  readonly content: string;
  readonly entry?: { readonly kind: string; readonly data: JsonValue };
  readonly replyTo: { readonly sessionId: string; readonly taskId: number; readonly key: string };
}

type ReplyState = { phase: "submit" } | { phase: "reply" };

export interface SessionServices {
  readonly sessionId: string;
  readonly directory: SessionDirectory;
  /** 別の session が使ったお金。task の予算に、task が持つ session の分を数えるのに使う。 */
  readonly sessionCost?: (sessionId: string) => Promise<number>;
}

/** 別の session から届いた依頼を会話に置く entry の kind。 */
export const REQUEST_ENTRY = "formica.request";

/** 依頼のデータのうち、続ける依頼で前の結果を運ぶ鍵。会話の RequestDoc には入れず、ResultDoc の始まりにする。 */
export const RESUME_RESULT = "resumeResult";

const isRecord = (value: JsonValue | undefined): value is { [key: string]: JsonValue } => value !== undefined && value !== null && typeof value === "object" && !Array.isArray(value);

/** モデルの答えの entry から文章だけを取り出す。 */
export function answerText(entry: EntryRecord | undefined): string | undefined {
  const message = entry?.model?.[0] as { role?: string; content?: unknown } | undefined;
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return undefined;
  return (message.content as { type: string; text?: string }[])
    .filter((block) => block.type === "text")
    .map((block) => block.text ?? "")
    .join("");
}

/**
 * 別の session から届いた依頼を会話に入れ、答えが出たら依頼した task に signal で返す task。
 * 依頼は SubmissionSettled の通知を待って眠るので、答えが出るまで何も持たない。Pod が落ちても眠りは storage に残る。
 */
export type RemoteReply = {
  status: "done" | "unanswered" | "aborted";
  answer?: string;
  reason?: string;
  /** reason の中身。model_error ならモデルの呼び出しの誤りの文。 */
  detail?: string;
  result?: Record<string, JsonValue>;
};

/** 依頼した task に返事を送る。返事の id は返す側の task から決まるので、やり直しても一度しか届かない。 */
export async function replyToRemote(
  services: SessionServices,
  replyTo: RemoteReplyInput["replyTo"],
  taskId: number,
  value: RemoteReply,
): Promise<void> {
  const message: MailboxMessage = {
    kind: "signal",
    taskId: replyTo.taskId,
    signal: RemoteSettled.name,
    key: replyTo.key,
    value: value as JsonValue,
  };
  await services.directory.send(`reply:${services.sessionId}:${taskId}`, replyTo.sessionId, message);
}

/**
 * 依頼への返事を送る task。withholdAnswer を true にすると、モデルの答えの文章を返さず、結果の document だけを返す。judge は
 * holdout の scenario を読むので、答えの文章には scrub を通らない scenario の文面が入りうる。
 */
export function createRemoteReplyTask(services: SessionServices, options: { readonly withholdAnswer?: boolean } = {}) {
  const reply = (input: RemoteReplyInput, taskId: number, value: RemoteReply) =>
    replyToRemote(services, input.replyTo, taskId, value);
  return withRetries(defineTask<RemoteReplyInput, ReplyState, null>({
    name: "formica.remote-reply",
    version: 1,
    initial: () => ({ phase: "submit" }),
    phases: {
      submit: async (task, runtime, context) => {
        const conversationId = task.input.conversationId as ConversationId;
        const conversation = await runtime.conversation(conversationId, context);
        if (conversation === undefined) throw new Error(`Unknown conversation ${conversationId}`);
        await runtime.commit(async (tx) => {
          await conversation.submit(tx, {
            type: "input",
            content: task.input.content,
            requestId: task.input.requestId,
            notify: { taskId: task.id, key: "settled" },
            ...(task.input.entry === undefined ? {} : { entry: task.input.entry }),
          });
          // 前の依頼の結果が混ざらないよう、依頼を入れるのと同じ commit で空にし、付いてきたデータを置く。上限の turn で終わった
          // 依頼を同じ会話で続けるときは、依頼した側が前の結果を RESUME_RESULT に入れて送り、それを結果の始まりにする。
          // 返事を待つ依頼を送れるのは、sendRemote で依頼した task だけで、ResultDoc はその task にだけ返る。評価では依頼する judge の
          // 会話が評価される候補の process にあるが、候補は RESUME_RESULT が無くても依頼の文とデータを決め、返った結果で何を出すかも
          // 決める。採点は ResultDoc ではなく、採点する process の run_scenarios が残す観察から数えるので、前の結果を偽っても点は動かない。
          const data = task.input.entry?.data;
          const { [RESUME_RESULT]: resume, ...request } = isRecord(data) ? data : {};
          (await tx.doc(ResultDoc, conversationId)).value = isRecord(resume) ? resume : {};
          (await tx.doc(RequestDoc, conversationId)).data = request;
          return { status: "sleeping", signals: [SubmissionSettled.key("settled")], checkpoint: { phase: "reply" } };
        }, context);
      },
      reply: async (task, runtime, context) => {
        const state = await runtime.readSignal(SubmissionSettled, "settled", context);
        const settled = state !== undefined && "value" in state ? state.value : undefined;
        const conversationId = task.input.conversationId as ConversationId;
        // afterRun の task は答えが出て submission が settle したあとで走る。結果はそこで書かれるので、会話が止まるまで待つ。
        await (await runtime.conversation(conversationId, context))?.waitForIdle(context);
        const result = (await runtime.snapshot(ResultDoc, conversationId, context))?.value ?? {};
        if (settled?.status === "done" && "answer" in settled && settled.answer !== undefined) {
          const answer = options.withholdAnswer === true ? undefined : answerText(await runtime.entry(settled.answer, context));
          await reply(task.input, task.id, { status: "done", ...(answer === undefined ? {} : { answer }), result });
        } else {
          // 理由の種類だけでは、モデルの呼び出しの失敗が Bedrock の一時の停止なのかが分からない。Pi Durable は model_error の文を
          // detail に置くので、それも返す。slidev-spot の #78 は、Bedrock の Service unavailable を model_error とだけ受け、plan の
          // 失敗に三回数えて止めた。
          const detail = settled !== undefined && "detail" in settled && settled.detail !== undefined ? (typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail)) : undefined;
          const reason = settled !== undefined && "reason" in settled ? String(settled.reason) : "no answer";
          await reply(task.input, task.id, { status: "unanswered", reason, ...(detail === undefined ? {} : { detail: detail.slice(0, 500) }), result });
        }
        await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
      },
    },
    abort: async (task, runtime, context) => {
      await reply(task.input, task.id, { status: "aborted", reason: "aborted" });
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  }), {
    // 依頼を会話に入れられないまま何度も失敗したら、依頼した task に答えられなかったと返して終える。
    giveUp: async (task, runtime, error, context) => {
      await reply(task.input, task.id, { status: "unanswered", reason: `the request failed: ${String(error).slice(0, 500)}` });
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "completed", result: null } }), context);
    },
  });
}

export interface RemoteRequest {
  readonly role: Role;
  /** 依頼先の session。task ごとに決め、同じ task の続きの依頼は同じ session に送る。 */
  readonly sessionId: string;
  readonly requestId: string;
  readonly content: string;
  /** 返事を待つ signal の key。一つの task の中で依頼ごとに変える。 */
  readonly key: string;
  readonly handoff?: string;
  /** 依頼に付けるデータ。受け手の会話の RequestDoc に置かれ、モデルの文章には混ざらない。 */
  readonly data?: Record<string, JsonValue>;
}

/**
 * task から別の役割の session に依頼を送る。session を作るのも依頼を送るのも id で冪等なので、
 * phase が途中で落ちてやり直しても、session と依頼は一つずつしかできない。送ったあとは RemoteSettled で眠る。
 */
export async function sendRemote(
  services: SessionServices,
  taskId: TaskId | number,
  request: RemoteRequest,
): Promise<void> {
  await services.directory.create({
    sessionId: request.sessionId,
    role: request.role,
    owner: { sessionId: services.sessionId, taskId },
  });
  await services.directory.send(`request:${request.sessionId}:${request.requestId}`, request.sessionId, {
    kind: "submit",
    requestId: request.requestId,
    content: request.content,
    replyTo: { sessionId: services.sessionId, taskId, key: request.key },
    ...(request.handoff === undefined ? {} : { handoff: request.handoff }),
    ...(request.data === undefined ? {} : { entry: { kind: REQUEST_ENTRY, data: request.data } }),
  });
}

/** task が持つ session をすべて止める。task を止めれば、配下の会話と sandbox がまとめて止まる。 */
export async function abortOwnedSessions(services: SessionServices, taskId: number, reason: string): Promise<void> {
  for (const session of await services.directory.ownedBy({ sessionId: services.sessionId, taskId })) {
    if (session.status === "closed") continue;
    await services.directory.send(`abort:${session.sessionId}:${taskId}`, session.sessionId, { kind: "abort", reason });
  }
}

/**
 * task が持つ session のすべての会話が使ったお金。task の予算には、task が依頼した planner、QA、builder、judge、
 * session を数える。review や subagent の子の会話も、その session の中にあるので入る。
 */
export async function ownedCost(services: SessionServices, taskId: number): Promise<number> {
  if (services.sessionCost === undefined) return 0;
  let total = 0;
  for (const session of await services.directory.ownedBy({ sessionId: services.sessionId, taskId })) total += await services.sessionCost(session.sessionId);
  return total;
}

/** RemoteSettled の値を読む。眠りが期限で覚めたときは undefined。 */
export async function readRemote<I, S, R, H extends object>(
  runtime: TaskRuntime<I, S, R, H>,
  key: string,
  context: Context,
) {
  const state = await runtime.readSignal(RemoteSettled, key, context);
  return state !== undefined && "value" in state ? state.value : undefined;
}
