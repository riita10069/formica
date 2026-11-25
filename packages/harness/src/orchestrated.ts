import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Context } from "@temporalio/activity";
import { ApplicationFailure, CancelledFailure } from "@temporalio/common";
import type { ControlActivities, DriveInput, DriveResult } from "@formica/orchestration";
import type { PostgresSessionDirectory } from "@formica/storage-postgres";
import { SessionBusyError, SessionHandedOffError, type Worker } from "./worker.ts";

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
        if (error instanceof SessionBusyError || error instanceof SessionHandedOffError) throw ApplicationFailure.retryable(error.message, error.name);
        throw error;
      }
    },
  };
}

/**
 * dispatcher の Pod が受ける制御の activity。期限が来たときと定期実行のときに、役割の session の mailbox に依頼を書く。書けば
 * dispatcher がその session の workflow に知らせ、役割の Pod が 0 でも KEDA が起こす。同じ依頼の ID は一度しか書かない。
 */
export function controlActivities(directory: Pick<PostgresSessionDirectory, "send">): ControlActivities {
  return {
    async notify(input) {
      await directory.send(`control:${input.requestId}`, input.sessionId, { kind: "submit", requestId: input.requestId, content: input.content });
    },
  };
}
