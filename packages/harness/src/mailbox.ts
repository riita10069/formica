import type { Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { AnyTask, Harness, SignalToken, Task, Tx } from "@earendil-works/pi-durable";
import type { PendingMessage } from "@formica/core";
import { MailboxDoc } from "./docs.ts";
import type { RemoteReplyInput, SessionServices } from "./remote.ts";
import { RemoteSettled, SIGNALS } from "./signals.ts";

/** 処理済みとして覚えておく指示の数。ack の前に落ちたときだけ要るので、古いものから忘れる。 */
const REMEMBERED = 500;

export interface MailboxHandlers {
  /** 依頼を入れる会話。役割ごとに決まっている会話の ID を返す。 */
  conversationFor(context: Context): Promise<number>;
  /** 持ち主の task が止められたとき。会話を止め、sandbox を消し、session を閉じる。 */
  abort(reason: string, context: Context): Promise<void>;
  report(error: unknown, message: PendingMessage): void;
  /**
   * モデルを使わない役割は、依頼を会話に入れずに自分の task で受ける。publisher の push と merge がそうで、
   * 手順が決まった仕事にモデルの判断を挟まない。
   */
  requestTask?(input: RemoteReplyInput): { readonly task: AnyTask; readonly input: JsonValue } | undefined;
  /** 依頼に付いた entry を、会話に入れるのと同じ commit で document に反映する。PM の backlog の決まった更新に使う。 */
  onEntry?(tx: Tx, conversationId: number, entry: { readonly kind: string; readonly data: JsonValue }): Promise<void>;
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
  const fetched = await services.directory.pending(services.sessionId, 50);
  // 止める知らせは、前に並んだ指示がどうであっても先に届ける。task を止めれば配下がまとめて止まるようにするため。
  const pending = [...fetched.filter((p) => p.message.kind === "abort"), ...fetched.filter((p) => p.message.kind !== "abort")];
  let delivered = 0;
  // dead letter に移した指示は、依頼した task に答えられなかったと返してから待ちから外す。返す前に落ちても、次の巡回で
  // 同じ id の返事を送り直す。返さないと、依頼した task は期限のない眠りのまま WIP の枠を占め続ける。
  const bury = async (item: PendingMessage, reason: string) => {
    const { message } = item;
    if (message.kind === "submit" && message.replyTo !== undefined) {
      await services.directory.send(`dead:${item.id}`, message.replyTo.sessionId, {
        kind: "signal",
        taskId: message.replyTo.taskId,
        signal: RemoteSettled.name,
        key: message.replyTo.key,
        value: { status: "unanswered", reason: `The request could not be delivered: ${reason.slice(0, 500)}` },
      });
    }
    await services.directory.ack(item.id);
  };
  for (const item of pending) {
    const { message } = item;
    if (item.dead === true) {
      await bury(item, "it kept failing");
      continue;
    }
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
                const input: RemoteReplyInput = {
                  conversationId,
                  requestId: message.requestId,
                  content: message.content,
                  replyTo: message.replyTo,
                  ...(message.entry === undefined ? {} : { entry: message.entry as { kind: string; data: JsonValue } }),
                };
                const own = handlers.requestTask?.(input);
                marker = await tx.createTask(
                  (own?.task ?? replyTask) as typeof replyTask,
                  (own?.input ?? input) as RemoteReplyInput,
                  // 返事を待つ task は会話の仕事に数えない。数えると、会話が止まるのを待つ task が自分を待ち続ける。
                  // 会話を止めるときは background の仕事もまとめて止める。
                  { ownership: { kind: "conversation" }, conversationId: conversationId as never, background: true },
                );
              }
              if (message.entry !== undefined) await handlers.onEntry?.(tx, conversationId, message.entry as { kind: string; data: JsonValue });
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
          if (token === undefined) {
            // 知らない signal は何度試しても届かない。待つ側の task に届くことも無いので、記録して捨てる。
            handlers.report(new Error(`Unknown signal ${message.signal}`), item);
            break;
          }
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
      // 決まった回数を超えたら dead letter に移し、後ろの指示を塞がない。止める知らせだけは捨てると止まらない session が
      // 残り続けるので、回数を数えず、届くまで試し続ける。
      // signal も、捨てると待っている task が二度と起きず、予算の確かめも走らないまま WIP の枠を占め続けるので、届くまで試す。
      if (message.kind === "abort" || message.kind === "signal") break;
      if (await services.directory.fail(item.id, String(error))) {
        await bury(item, String(error));
        continue;
      }
      break;
    }
  }
  return { delivered, aborted: false };
}
