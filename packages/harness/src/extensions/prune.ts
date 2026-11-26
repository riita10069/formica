import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook } from "@earendil-works/pi-durable";

type Part = { type: string; text?: string; id?: string; name?: string; arguments?: unknown };
type ToolResult = { role: "toolResult"; toolCallId: string; toolName: string; content: Part[]; isError?: boolean };

/** 新しいほうから数えて、これだけのツールの結果の文字は手を付けずに残す。モデルが今使っている結果を消さない。 */
export const PROTECTED_CHARS = 160_000;
/** 消せる結果がこれだけたまってから、まとめて消す。毎回少しずつ消すと、prompt cache が毎回切れる。 */
export const PRUNE_BATCH_CHARS = 20_000;

const READERS = new Set(["read"]);
const WRITERS = new Set(["edit", "write"]);
const SEARCHERS = new Set(["grep", "find"]);
const EMPTY = /^(?:no (?:matches|files)(?: found)?\.?|\s*)$/i;

const textOf = (result: ToolResult) => result.content.map((p) => p.text ?? "").join("");
const pathOf = (args: unknown) => (args !== null && typeof args === "object" && typeof (args as { path?: unknown }).path === "string" ? (args as { path: string }).path.replace(/^\.\//, "") : undefined);

/**
 * モデル呼び出しを使わずに、もう要らないツールの結果を request から外す。Oh My Pi の pruning と read-supersede に倣う。
 *
 * 外すのは、あとで同じファイルを読み直したか書き換えた read の結果と、何も見つからなかった grep と find の結果だけで、どれも
 * 新しいほうから PROTECTED_CHARS の外にあるものに限る。外した結果は、何を外したかの一行に置き換える。会話の記録は変えないので、
 * 要ればもう一度読める。外せる結果が PRUNE_BATCH_CHARS に届くまでは何もしない。届いたあとは同じ結果を毎回同じ一行にするので、
 * request の頭はそろい、prompt cache は切れない。
 */
export function prune(messages: readonly Message[]): readonly Message[] | undefined {
  const calls = new Map<string, { name: string; path?: string }>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content as Part[]) {
      if (part.type === "toolCall" && part.id !== undefined) {
        const path = pathOf(part.arguments);
        calls.set(part.id, { name: part.name ?? "", ...(path === undefined ? {} : { path }) });
      }
    }
  }
  // 新しいほうから数えて PROTECTED_CHARS までの結果は守る。
  const protectedFrom = (() => {
    let seen = 0;
    for (let i = messages.length - 1; i >= 0; i--) {
      const message = messages[i]!;
      if (message.role !== "toolResult") continue;
      seen += textOf(message).length;
      if (seen > PROTECTED_CHARS) return i + 1;
    }
    return 0;
  })();
  // 結果ごとに、あとで同じファイルを読み直したか書き換えたかを見る。
  const laterTouch = new Map<string, number>();
  const elide = new Map<number, string>();
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "toolResult") continue;
    const result = message as unknown as ToolResult;
    const call = calls.get(result.toolCallId);
    if (call === undefined) continue;
    if (i < protectedFrom && result.isError !== true) {
      if (READERS.has(call.name) && call.path !== undefined && laterTouch.has(call.path)) elide.set(i, `[Output elided by formica: ${call.path} was read again or changed later. Read it again if you need it.]`);
      else if (SEARCHERS.has(call.name) && EMPTY.test(textOf(result).trim())) elide.set(i, `[Output elided by formica: this ${call.name} found nothing.]`);
    }
    if ((READERS.has(call.name) || WRITERS.has(call.name)) && call.path !== undefined && result.isError !== true) laterTouch.set(call.path, i);
  }
  let freed = 0;
  for (const i of elide.keys()) freed += textOf(messages[i] as unknown as ToolResult).length;
  if (freed < PRUNE_BATCH_CHARS) return undefined;
  return messages.map((message, i) => {
    const note = elide.get(i);
    return note === undefined ? message : ({ ...message, content: [{ type: "text", text: note }] });
  });
}

/** 要らなくなったツールの結果を request から外す extension。会話の記録は変えない。 */
export const PruneExtension = defineExtension({
  name: "formica.prune",
  hooks: [
    hook(GenerationTask, {
      beforeRequest: ({ messages }) => {
        const pruned = prune(messages);
        return pruned === undefined ? undefined : { messages: pruned };
      },
    }),
  ],
});
