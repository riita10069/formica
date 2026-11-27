import { WorkflowExecutionAlreadyStartedError, WorkflowNotFoundError, type Client } from "@temporalio/client";
import { controlQueueOf } from "./names.ts";
import type { Notice } from "./notices.ts";

/** 期限付きで人の答えや外の webhook を待つ workflow の ID。待つものごとに一つで、同じものを二度待たない。 */
export const waitIdOf = (key: string) => `deadline:${key}`;

/**
 * 期限付きの待ちを始める。役割は自分の namespace の control の task queue に、自分の session を宛先にして始める。期限が来れば
 * dispatcher がその session の mailbox に notice の文を書く。同じ key の待ちがもう動いていれば、新しく始めない。
 */
export async function startWait(client: Client, role: string, input: { readonly key: string; readonly timeoutSeconds: number; readonly sessionId: string; readonly notice: Notice }): Promise<"started" | "already waiting"> {
  try {
    await client.workflow.start("deadlineWorkflow", {
      workflowId: waitIdOf(input.key),
      taskQueue: controlQueueOf(role),
      args: [{ key: input.key, timeoutSeconds: input.timeoutSeconds, onTimeout: { sessionId: input.sessionId, notice: input.notice } }],
    });
    return "started";
  } catch (error) {
    if (error instanceof WorkflowExecutionAlreadyStartedError) return "already waiting";
    throw error;
  }
}

/** 待っていたものが来たので待ちを終える。もう終わっているか無ければ何もしない。 */
export async function settleWait(client: Client, key: string, by: string): Promise<"settled" | "not waiting"> {
  try {
    await client.workflow.getHandle(waitIdOf(key)).signal("settle", by);
    return "settled";
  } catch (error) {
    if (error instanceof WorkflowNotFoundError) return "not waiting";
    throw error;
  }
}
