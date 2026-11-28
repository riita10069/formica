import { noticeText } from "@formica/orchestration";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Context } from "@temporalio/activity";
import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import type { ControlActivities, DriveInput, DriveResult } from "@formica/orchestration";
import { MailboxIdTakenError, type PostgresSessionDirectory } from "@formica/storage-postgres";
import { SessionBusyError, SessionHaltedError, SessionHandedOffError, type Worker } from "./worker.ts";

/**
 * session の workflow が出す activity。Temporal が配った session を、この Pod の worker で仕事が無くなるまで動かす。
 * キャンセルなら session を閉じてキャンセルとして終え、worker が止まるときと、別の worker が lease を持っているときは、
 * Temporal に別の worker で試し直させる。
 */
export function driveActivities(worker: Worker): { drive(input: DriveInput): Promise<DriveResult> } {
  return {
    async drive(input) {
      const ctx = Context.current();
      try {
        const outcome = await worker.drive(input.sessionId, { heartbeat: (details) => ctx.heartbeat(details), signal: ctx.cancellationSignal }, BACKGROUND_CONTEXT);
        return { outcome };
      } catch (error) {
        if (ctx.cancellationSignal.aborted) throw new CancelledFailure(error instanceof Error ? error.message : String(error));
        // 縮めるときの引き継ぎは落ちではないので、activity を正しく終えて workflow に配り直させる。試し直しに数えると、引き継ぎの
        // たびに試し直しの回数が増え、そのあとの一度の落ちで見張りが試し直しの続く滞りと読む。
        if (error instanceof SessionHandedOffError) return { outcome: "handed-off" };
        // 別の worker が lease を持っているときは、少し間を空けて試し直す。停止スイッチは、外すまで間を延ばしながら試し直し、
        // 多くの session が一秒ごとに Temporal を叩かないようにする。見張りは、この二つを試し直しの続く滞りに数えない。
        if (error instanceof SessionBusyError) throw ApplicationFailure.create({ message: error.message, type: error.name, nextRetryDelay: "5 seconds" });
        if (error instanceof SessionHaltedError) throw ApplicationFailure.retryable(error.message, error.name);
        throw error;
      }
    },
  };
}

/**
 * dispatcher の process の中から、役割の session の mailbox に知らせを書く。文は呼び手の formica のコードが決める。activity では
 * ないので、Temporal から呼ばれることはない。書くのは、その役割の session だけ。
 */
export function controlWriter(directory: Pick<PostgresSessionDirectory, "send" | "get">, role: string) {
  return {
    async write(input: { readonly sessionId: string; readonly requestId: string; readonly content: string }): Promise<"sent" | "duplicate"> {
      const session = await directory.get(input.sessionId);
      if (session?.role !== role) {
        throw ApplicationFailure.nonRetryable(`the ${role} control queue may only notify the ${role} role's sessions, not ${input.sessionId}`, "ForeignSession");
      }
      try {
        return (await directory.send(`control:${input.requestId}`, input.sessionId, { kind: "submit", requestId: input.requestId, content: input.content })) ? "sent" : "duplicate";
      } catch (error) {
        // 同じ id が別の中身で取られていれば、試し直しても変わらない。試し直し続けると、重ならないように動く定期実行が先に進めない。
        if (error instanceof MailboxIdTakenError) throw ApplicationFailure.nonRetryable(error.message, "MailboxIdTaken");
        throw error;
      }
    },
  };
}

/**
 * dispatcher の Pod が受ける制御の activity。期限が来たときと定期実行のときに、役割の session の mailbox に依頼を書く。書けば
 * dispatcher がその session の workflow に知らせ、役割の Pod が 0 でも KEDA が起こす。同じ依頼の ID は一度しか書かない。
 *
 * 役割の ServiceAccount は自分の namespace の writer なので、自分の control の task queue に期限や定期実行の workflow を始め、
 * 好きな session を名指せる。dispatcher はすべての役割の mailbox に書けるので、名指しのまま書けば、Aurora の行の決まりで
 * 自分の session にしか書けない builder が、judge やほかの役割を騙れてしまう。書くのは、その task queue の役割の session だけにする。
 */
export function controlActivities(directory: Pick<PostgresSessionDirectory, "send" | "get" | "park">, role: string, repos: () => readonly string[] = () => []): ControlActivities {
  const writer = controlWriter(directory, role);
  return {
    async notify(input) {
      // workflow が運ぶのは知らせの種類と値だけで、文はここで formica のコードが決める。Temporal の namespace の writer は誰でも
      // workflow を始められるので、任意の文を受けると、運用者の token から役割の会話に指示を書けてしまう。
      const content = noticeText(input.notice, repos());
      if (content === undefined) throw ApplicationFailure.nonRetryable(`the ${role} control queue writes only the notices formica defines`, "UnknownNotice");
      return writer.write({ sessionId: input.sessionId, requestId: input.requestId, content });
    },
    async park(input) {
      // 印を付けられるのも、その task queue の役割の session だけ。
      const session = await directory.get(input.sessionId);
      if (session?.role !== role) throw ApplicationFailure.nonRetryable(`the ${role} control queue may only park the ${role} role's sessions, not ${input.sessionId}`, "ForeignSession");
      await directory.park(input.sessionId, input.parked ?? true);
    },
  };
}
