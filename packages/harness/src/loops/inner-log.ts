import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Harness } from "@earendil-works/pi-durable";

/** Outer Loop に見せる Inner Loop の session の役割。judge と QA の session は holdout の scenario を持つので見せない。 */
export const INNER_LOG_ROLES: readonly string[] = ["planner", "builder"];

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max)}…` : text);

/**
 * Inner Loop の一つの session の root の会話を、Outer Loop が読める短い記録にする。モデルの答えの文章の頭と、呼んだツールの
 * 名前と、ツールが失敗したかどうかだけを並べる。ツールの出力そのものは、製品の出力や外の文章を含みうるので載せない。
 * モデルの答えの文章も、製品の出力を書き写せるので、指示として読まれないよう文字列として引用する。
 */
export async function digestSession(harness: Harness, limit = 400): Promise<string[]> {
  const root = await harness.root(BACKGROUND_CONTEXT);
  const { items } = await root.entries({ order: "ascending" }, limit, undefined, BACKGROUND_CONTEXT);
  const lines: string[] = [];
  for (const entry of items) {
    for (const message of (entry.model ?? []) as readonly { role: string; content?: unknown; toolName?: string; isError?: boolean }[]) {
      if (message.role === "assistant" && Array.isArray(message.content)) {
        for (const part of message.content as { type: string; text?: string; name?: string }[]) {
          if (part.type === "text" && part.text !== undefined && part.text.trim() !== "") lines.push(`assistant said: ${JSON.stringify(clip(part.text.trim().replace(/\s+/g, " "), 300))}`);
          if (part.type === "toolCall" && part.name !== undefined) lines.push(`tool call: ${part.name}`);
        }
      } else if (message.role === "toolResult") {
        lines.push(`tool result: ${message.toolName ?? "unknown"}${message.isError === true ? " failed" : ""}`);
      }
    }
  }
  return lines;
}
