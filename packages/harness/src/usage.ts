import type { Context } from "@earendil-works/chord/context";
import { UsageDoc, type ConversationId, type DocumentReader } from "@earendil-works/pi-durable";

/** 会話がこれまでに使ったお金。モデルの呼び出しとツールが報告した分を足す。予算と比べるのに使う。 */
export async function conversationCost(read: DocumentReader, conversationId: ConversationId, context: Context): Promise<number> {
  const usage = await read.snapshot(UsageDoc, conversationId, context);
  if (usage === undefined) return 0;
  let total = 0;
  for (const bucket of [usage.models, usage.tools]) {
    for (const entry of Object.values(bucket)) total += (entry as { cost?: { total?: number } }).cost?.total ?? 0;
  }
  return total;
}
