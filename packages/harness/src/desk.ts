import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import { defineTask, type TaskRuntime, type ToolExecutionApi } from "@earendil-works/pi-durable";
import type { Role } from "@formica/core";
import { withRetries } from "./phases.ts";
import { abortOwnedSessions, readRemote, sendRemote, type RemoteReply, type SessionServices } from "./remote.ts";
import { RemoteSettled } from "./signals.ts";

/** 作業の机に頼む一回分。机は同じ役割の別の session で、頼んだ task だけが持つ。 */
export interface DeskAsk {
  readonly sessionId: string;
  readonly content: string;
  readonly handoff?: string;
  readonly data?: Record<string, JsonValue>;
}

/** 作業の進み。ask なら机に頼んで返事を待ち、done なら会話に一言残して終える。 */
export type DeskStep = { readonly ask: DeskAsk; readonly memo: JsonValue } | { readonly done: string };

/** 机に頼んだ返事。期限までに返事が無ければ timedOut が true。 */
export interface DeskReply {
  readonly reply?: RemoteReply;
  readonly timedOut: boolean;
}

type DeskState = { phase: "next"; round: number; memo: JsonValue } | { phase: "wait"; round: number; memo: JsonValue } | { phase: "note"; summary: string };

/** 机の返事を待つ上限。builder の長い run より長くする。 */
export const DESK_TIMEOUT_MS = 6 * 3_600_000;

/**
 * 役割が自分の仕事を進める task。人間が自分の机で作業するのと同じく、役割の会話は Issue や PR を見て仕事を決め、重い作業は
 * 同じ役割の作業の session に頼む。作業の session は、頼んだ task だけが持ち、task が終われば止まる。頼む先はいつも同じ役割で、
 * ほかの役割に頼む経路は無い。next は、前の返事を受けて次に頼むことか、終わりの一言を返す。GitHub への書き込みは next の中で
 * 行い、やり直されても二度書かないよう、書く側で確かめる。
 */
export function createDeskTask<I extends JsonValue>(options: {
  readonly name: string;
  readonly role: Role;
  readonly services: () => SessionServices;
  readonly initialMemo: (input: I) => JsonValue;
  readonly next: (input: I, memo: JsonValue, reply: DeskReply | undefined, taskId: number, context: Context) => Promise<DeskStep>;
  readonly timeoutMs?: number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}) {
  type Runtime = TaskRuntime<I, DeskState, null, object>;
  const timeout = options.timeoutMs ?? DESK_TIMEOUT_MS;
  const advance = async (task: { readonly id: number; readonly input: I }, runtime: Runtime, round: number, memo: JsonValue, reply: DeskReply | undefined, context: Context) => {
    const step = await options.next(task.input, memo, reply, task.id, context);
    if ("done" in step) return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "note", summary: step.done } }), context));
    const key = `desk-${round}`;
    await sendRemote(options.services(), task.id, {
      role: options.role,
      sessionId: step.ask.sessionId,
      requestId: `${options.name}:${task.id}:${round}`,
      key,
      content: step.ask.content,
      ...(step.ask.handoff === undefined ? {} : { handoff: step.ask.handoff }),
      ...(step.ask.data === undefined ? {} : { data: step.ask.data }),
    });
    // 机が閉じていれば、頼みは誰にも読まれず、期限まで眠ったまま次の仕事を塞ぐ。worker は机を一分ごとに確かめて閉じるので、
    // 閉じた直後に次の件を頼むことがある。slidev-spot の #77 は、PM の gave-up で机が閉じた二秒後に次の件を頼み、六時間眠った。
    if ((await options.services().directory.get(step.ask.sessionId))?.status === "closed") {
      return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "note", summary: `The ${options.name} work ${task.id} was stopped: its desk ${step.ask.sessionId} was closed.` } }), context));
    }
    await runtime.commit(() => ({ status: "sleeping", signals: [RemoteSettled.key(key)], until: runtime.now() + timeout, checkpoint: { phase: "wait", round, memo: step.memo } }), context);
  };
  return withRetries(defineTask<I, DeskState, null>({
    name: options.name,
    version: 1,
    initial: (input) => ({ phase: "next", round: 0, memo: options.initialMemo(input) }),
    phases: {
      next: async (task, runtime, context) => {
        if (task.state.checkpoint.phase !== "next") return;
        await advance(task, runtime, task.state.checkpoint.round, task.state.checkpoint.memo, undefined, context);
      },
      wait: async (task, runtime, context) => {
        if (task.state.checkpoint.phase !== "wait") return;
        const { round, memo } = task.state.checkpoint;
        const reply = await readRemote(runtime, `desk-${round}`, context);
        // 机が止められたら、作業もそこで終える。担当を外されたり Issue が閉じたりして worker が止めた机に頼み直すと、閉じた机は
        // 二度と返事をせず、期限まで眠ったまま次の仕事を塞ぐ。
        if (reply?.status === "aborted") {
          return void (await runtime.commit(() => ({ status: "running", checkpoint: { phase: "note", summary: `The ${options.name} work ${task.id} was stopped: ${reply.reason ?? "aborted"}.` } }), context));
        }
        // 期限までに返事が無ければ、机を止めてから next に知らせる。机が後から返事をしても、もう待っていない。
        if (reply === undefined) await abortOwnedSessions(options.services(), task.id, "the desk did not answer in time");
        await advance(task, runtime, round + 1, memo, { ...(reply === undefined ? {} : { reply }), timedOut: reply === undefined }, context);
      },
      note: async (task, runtime, context) => {
        if (task.state.checkpoint.phase !== "note") return;
        const summary = task.state.checkpoint.summary;
        // 机をすべて止め、sandbox を手放してから、役割の会話に結果を一言残す。
        await abortOwnedSessions(options.services(), task.id, "the work finished");
        const root = await runtime.conversation(runtime.conversationId, context);
        await runtime.commit(async (tx) => {
          await root?.submit(tx, { type: "input", content: summary, requestId: `${options.name}:done:${task.id}` });
          return { status: "terminal", outcome: { status: "completed", result: null } };
        }, context);
      },
    },
    abort: async (task, runtime, context) => {
      await abortOwnedSessions(options.services(), task.id, "the work was stopped");
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  }), {
    // 何度やり直しても進めない作業は、諦めたことを会話に残して終える。役割は次の見回りで GitHub を見て、やり直すかを決める。
    giveUp: async (task, runtime, error, context) => {
      await runtime.commit(() => ({ status: "running", checkpoint: { phase: "note", summary: `The ${options.name} work ${task.id} failed: ${String(error).slice(0, 300)}` } }), context);
    },
    ...(options.log === undefined ? {} : { log: options.log }),
  });
}

/** 前に始めた作業の task が、まだ終わっていないか。同じ Issue の作業を二つ走らせない。 */
export async function working(api: Pick<ToolExecutionApi, "getTask">, taskId: number | undefined, context: Context): Promise<boolean> {
  if (taskId === undefined) return false;
  const status = (await api.getTask(taskId as never, context))?.state.status;
  return status !== undefined && status !== "completing" && status !== "terminal";
}
