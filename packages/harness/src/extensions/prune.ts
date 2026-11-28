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

/** read が一行目から終わりまでの行を返したか。outline と、続きのある範囲は丸ごととみなさない。 */
const wholeContent = (output: string) => /^1:[^|\s]+\|/.test(output) && !/more lines; continue with offset/.test(output);
const textOf = (result: ToolResult) => result.content.map((p) => p.text ?? "").join("");
const pathOf = (args: unknown) => (args !== null && typeof args === "object" && typeof (args as { path?: unknown }).path === "string" ? (args as { path: string }).path.replace(/^\.\//, "") : undefined);

/**
 * モデル呼び出しを使わずに、もう要らないツールの結果を request から外す。Oh My Pi の pruning と read-supersede に倣う。
 *
 * 外すのは、あとで同じファイルを丸ごと読み直したか書き換えた read の結果と、何も見つからなかった grep と find の結果だけで、
 * どれも新しいほうから PROTECTED_CHARS の外にあるものに限る。外した結果は、何を外したかの一行に置き換える。会話の記録は変えない
 * ので、要ればもう一度読める。
 */
/** prune の幅。Agent の YAML の extensionSettings で替えられる。 */
export interface PruneSettings {
  readonly protectedChars?: number;
  readonly batchChars?: number;
}

export function prune(messages: readonly Message[], settings: PruneSettings = {}): readonly Message[] | undefined {
  const protectedChars = settings.protectedChars ?? PROTECTED_CHARS;
  const batchChars = settings.batchChars ?? PRUNE_BATCH_CHARS;
  const calls = new Map<string, { name: string; path?: string; whole: boolean }>();
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content as Part[]) {
      if (part.type === "toolCall" && part.id !== undefined) {
        const path = pathOf(part.arguments);
        const args = (part.arguments ?? {}) as { offset?: unknown; limit?: unknown };
        calls.set(part.id, { name: part.name ?? "", ...(path === undefined ? {} : { path }), whole: args.offset === undefined && args.limit === undefined });
      }
    }
  }
  // ツールの結果の文字を古いほうから数え、新しい PROTECTED_CHARS を守る。切れ目は PRUNE_BATCH_CHARS ずつしか進めない。切れ目より
  // 前の結果を外すかどうかは切れ目より前の messages だけで決めるので、切れ目が次に進むまで request の頭は同じになり、prompt cache
  // は切れない。
  const sizes = messages.map((message) => (message.role === "toolResult" ? textOf(message as unknown as ToolResult).length : 0));
  const total = sizes.reduce((a, b) => a + b, 0);
  const budget = Math.floor(Math.max(0, total - protectedChars) / batchChars) * batchChars;
  if (budget === 0) return undefined;
  let cut = 0;
  for (let seen = 0; cut < messages.length && seen + sizes[cut]! <= budget; cut++) seen += sizes[cut]!;
  // 切れ目より前で、あとで同じファイルを丸ごと読み直したか書き換えた read と、何も見つからなかった検索を外す。範囲を決めた
  // read は、ほかの範囲を読んでも外さない。
  const superseded = new Set<string>();
  const elide = new Map<number, string>();
  for (let i = cut - 1; i >= 0; i--) {
    const message = messages[i]!;
    if (message.role !== "toolResult") continue;
    const result = message as unknown as ToolResult;
    const call = calls.get(result.toolCallId);
    if (call === undefined || result.isError === true) continue;
    if (READERS.has(call.name) && call.path !== undefined && superseded.has(call.path)) elide.set(i, `[Output elided by formica: ${call.path} was read again whole or changed later. Read it again if you need it.]`);
    else if (SEARCHERS.has(call.name) && EMPTY.test(textOf(result).trim())) elide.set(i, `[Output elided by formica: this ${call.name} found nothing.]`);
    // 丸ごと読んだとみなすのは、範囲を決めずに読み、行の中身が一行目から終わりまで返ったときだけにする。長いファイルは範囲を
    // 決めないと outline だけが返り、前に読んだ範囲の行を読み直したことにはならない。
    if (call.path !== undefined && (WRITERS.has(call.name) || (READERS.has(call.name) && call.whole && wholeContent(textOf(result))))) superseded.add(call.path);
  }
  if (elide.size === 0) return undefined;
  return messages.map((message, i) => {
    const note = elide.get(i);
    return note === undefined ? message : ({ ...message, content: [{ type: "text", text: note }] });
  });
}

/** 要らなくなったツールの結果を request から外す extension。会話の記録は変えない。 */
export const createPruneExtension = (settings: PruneSettings = {}) => defineExtension({
  name: "formica.prune",
  hooks: [
    hook(GenerationTask, {
      beforeRequest: ({ messages }) => {
        const pruned = prune(messages, settings);
        return pruned === undefined ? undefined : { messages: pruned };
      },
    }),
  ],
});

export const PruneExtension = createPruneExtension();
