import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { Harness, SignalToken, Task } from "@earendil-works/pi-durable";
import type { PendingMessage } from "@formica/core";
import { MailboxDoc } from "./docs.ts";
import type { RemoteReplyInput, SessionServices } from "./remote.ts";
import { SIGNALS } from "./signals.ts";

/** 処理済みとして覚えておく指示の数。ack の前に落ちたときだけ要るので、古いものから忘れる。 */
const REMEMBERED = 500;

export interface MailboxHandlers {
  /** 依頼を入れる会話。役割ごとに決まっている会話の ID を返す。 */
  conversationFor(context: Context): Promise<number>;
  /** 持ち主の task が止められたとき。会話を止め、sandbox を消し、session を閉じる。 */
  abort(reason: string, context: Context): Promise<void>;
  report(error: unknown, message: PendingMessage): void;
}

/**
 * mailbox に届いた指示を、この session の Harness に渡す。依頼は RemoteReplyTask に変え、
 * それを作る commit で処理済みの印も残すので、ack の前に Pod が落ちても二度は入らない。
 */
export async function deliverMailbox(
  harness: Harness,
  services: SessionServices,
  replyTask: Task<RemoteReplyInput, { phase: "submit" } | { phase: "reply" }, null, object>,
  handlers: MailboxHandlers,
  context: Context,
): Promise<{ delivered: number; aborted: boolean }> {
  const pending = await services.directory.pending(services.sessionId, 50);
  let delivered = 0;
  for (const item of pending) {
    const { message } = item;
    try {
      switch (message.kind) {
        case "submit": {
          const processed = (await harness.snapshot(MailboxDoc, context))?.processed ?? {};
          if (processed[item.id] === undefined) {
            const conversationId = await handlers.conversationFor(context);
            const conversation = await harness.conversation(conversationId as never, context);
            if (conversation === undefined) throw new Error(`Conversation ${conversationId} is missing`);
            // Ralph の一件ごとの run は、前の run の覚え書きだけを持つ新しい context で始める。
            if (message.handoff !== undefined) await conversation.reset(message.handoff, context);
            await harness.commit(async (tx) => {
              let marker = 0;
              if (message.replyTo === undefined) {
                await conversation.submit(tx, {
                  type: "input",
                  content: message.content,
                  requestId: message.requestId,
                  ...(message.entry === undefined ? {} : { entry: message.entry as { kind: string; data: JsonValue } }),
                });
              } else {
                marker = await tx.createTask(
                  replyTask,
                  {
                    conversationId,
                    requestId: message.requestId,
                    content: message.content,
                    replyTo: message.replyTo,
                    ...(message.entry === undefined ? {} : { entry: message.entry as { kind: string; data: JsonValue } }),
                  },
                  { ownership: { kind: "conversation" }, conversationId: conversationId as never },
                );
              }
              const doc = await tx.doc(MailboxDoc);
              doc.processed[item.id] = marker;
              const keys = Object.keys(doc.processed);
              for (const key of keys.slice(0, Math.max(0, keys.length - REMEMBERED))) delete doc.processed[key];
            }, context);
          }
          break;
        }
        case "signal": {
          const token = SIGNALS[message.signal as keyof typeof SIGNALS] as SignalToken<JsonValue> | undefined;
          if (token === undefined) throw new Error(`Unknown signal ${message.signal}`);
          // delivered、duplicate、closed、not_found はどれも送り手への最終の答えなので、どれでも ack する。
          await harness.signal(message.taskId as never, token, message.key, message.value, context);
          break;
        }
        case "abort": {
          await handlers.abort(message.reason, context);
          await services.directory.ack(item.id);
          return { delivered: delivered + 1, aborted: true };
        }
      }
      await services.directory.ack(item.id);
      delivered++;
    } catch (error) {
      handlers.report(error, item);
      // 処理できなかった指示は残し、次の巡回でもう一度試す。後ろの指示が先に入らないよう、ここで止める。
      break;
    }
  }
  return { delivered, aborted: false };
}
