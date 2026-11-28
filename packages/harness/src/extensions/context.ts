import type { Message } from "@earendil-works/pi-ai";
import { defineDoc, defineExtension, defineTool, GenerationTask, hook, type JsonObject } from "@earendil-works/pi-durable";
import { arr, obj, opt, str } from "@earendil-works/pi-schema";
import {
  createCore,
  createInitialState,
  deactivateBlock,
  defaultConfig,
  estimateTokensFast,
  isSummaryMessageId,
  type CompressionState,
  type CoreMessage,
} from "acp-kernel";

/** acp-kernel の状態。compress と decompress のツールだけが書き、beforeRequest はそれを読んで畳む。 */
export const ContextDoc = defineDoc<{ state: JsonObject | null }>({
  kind: "formica.context",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ state: null }),
  checkpointWhen: () => true,
});

interface Projection {
  readonly cores: CoreMessage[];
  /** core の id から、もとの message の位置へ。 */
  readonly origin: Map<string, number>;
}

type Part = { type: string; text?: string; id?: string; name?: string; arguments?: unknown };

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? (content as Part[])
          .filter((part) => part.type === "text")
          .map((part) => part.text ?? "")
          .join("\n")
      : "";

/**
 * Pi の message を acp-kernel の CoreMessage に写す。id は message の時刻と並びから作り、
 * 後ろに message が足されても前の id が変わらないようにする。モデルが compress で指す範囲の目印がずれないため。
 */
export function project(messages: readonly Message[]): Projection {
  const cores: CoreMessage[] = [];
  const origin = new Map<string, number>();
  const seen = new Map<number, number>();
  messages.forEach((message, index) => {
    const timestamp = (message as { timestamp?: number }).timestamp ?? 0;
    const occurrence = seen.get(timestamp) ?? 0;
    seen.set(timestamp, occurrence + 1);
    const base = `${timestamp}.${occurrence}`;
    const push = (core: CoreMessage) => {
      cores.push(core);
      origin.set(core.id, index);
    };
    if (message.role === "user") {
      push({ id: `u${base}`, role: "user", contentType: "text", text: textOf(message.content) });
    } else if (message.role === "assistant") {
      const parts = message.content as Part[];
      const text = textOf(parts);
      if (text !== "") push({ id: `a${base}`, role: "assistant", contentType: "text", text });
      for (const part of parts) {
        if (part.type !== "toolCall") continue;
        push({
          id: `a${base}:${part.id ?? ""}`,
          role: "assistant",
          contentType: "tool-call",
          toolName: part.name ?? "",
          toolCallId: part.id ?? "",
          text: JSON.stringify(part.arguments ?? {}),
        });
      }
    } else if (message.role === "toolResult") {
      const result = message as { toolCallId: string; toolName: string; content: unknown };
      push({
        id: `t${base}`,
        role: "tool",
        contentType: "tool-result",
        toolName: result.toolName,
        toolCallId: result.toolCallId,
        text: textOf(result.content),
      });
    }
  });
  return { cores, origin };
}

/**
 * acp-kernel が残した core を Pi の message に戻す。畳まれた範囲は要約の user message になる。
 * 片方だけが残った tool の呼び出しと結果は provider に拒まれるので、対のそろわないものは落とす。
 */
export function unproject(messages: readonly Message[], projection: Projection, kept: readonly CoreMessage[]): Message[] {
  const keptIds = new Set(kept.map((core) => core.id));
  const out: Message[] = [];
  const emitted = new Set<number>();
  // system の entry のように acp-kernel に渡さない message は、もとの位置のまま残す。
  const projected = new Set(projection.origin.values());
  let next = 0;
  const flushUntil = (index: number) => {
    for (; next < index; next++) if (!projected.has(next)) out.push(messages[next]!);
  };
  for (const core of kept) {
    if (isSummaryMessageId(core.id)) {
      out.push({ role: "user", content: [{ type: "text", text: core.text ?? "" }], timestamp: 0 });
      continue;
    }
    const index = projection.origin.get(core.id);
    if (index === undefined || emitted.has(index)) continue;
    flushUntil(index);
    emitted.add(index);
    const message = messages[index]!;
    // acp-kernel が文章に <acp> の目印を書き込んだので、文章はその写しの方を使う。モデルはこの目印で範囲を指す。
    const rendered = kept.find((c) => c.contentType === "text" && projection.origin.get(c.id) === index)?.text;
    if (message.role === "user") {
      out.push(rendered === undefined ? message : ({ ...message, content: rendered }));
      continue;
    }
    if (message.role !== "assistant") {
      out.push(message);
      continue;
    }
    // 畳まれた tool の呼び出しは、その message から外す。
    const timestamp = (message as { timestamp?: number }).timestamp ?? 0;
    const prefix = projection.cores.find((c) => projection.origin.get(c.id) === index)?.id.replace(/:.*$/, "") ?? `a${timestamp}`;
    const calls = (message.content as Part[]).filter(
      (part) => part.type === "toolCall" && keptIds.has(`${prefix}:${part.id ?? ""}`),
    );
    const others = (message.content as Part[]).filter((part) => part.type !== "toolCall" && part.type !== "text");
    const texts = rendered === undefined ? [] : [{ type: "text", text: rendered }];
    const parts = [...others, ...texts, ...calls];
    if (parts.length > 0) out.push({ ...message, content: parts } as Message);
  }
  flushUntil(messages.length);
  const calls = new Set<string>();
  for (const message of out) {
    if (message.role !== "assistant") continue;
    for (const part of message.content as Part[]) if (part.type === "toolCall" && part.id !== undefined) calls.add(part.id);
  }
  const results = new Set<string>();
  const paired = out.filter((message) => {
    if (message.role !== "toolResult") return true;
    const id = (message as { toolCallId: string }).toolCallId;
    if (!calls.has(id)) return false;
    results.add(id);
    return true;
  });
  return paired
    .map((message) => {
      if (message.role !== "assistant") return message;
      const parts = (message.content as Part[]).filter((part) => part.type !== "toolCall" || results.has(part.id ?? ""));
      return parts.length > 0 ? ({ ...message, content: parts } as Message) : undefined;
    })
    .filter((message): message is Message => message !== undefined);
}

export interface ContextOptions {
  /** モデルの context の大きさ。acp-kernel がいつ畳むよう促すかを決める。 */
  readonly contextWindow: number;
  /** acp-kernel の設定の上書き。直近の何件を畳ませないかなどを、役割ごとに変える。 */
  readonly overrides?: Parameters<typeof defaultConfig>[1];
}

/**
 * context の extension。billion-context の圧縮の核である acp-kernel を組み込み、モデルが自分で compress を呼んで
 * 使い終わった範囲を要約に畳む。畳んだ範囲のもとの発言は storage に残るので、decompress で読み戻せる。
 * 常駐する triage と PM は、一本の会話を何か月も続けるので、これで畳み続ける。
 */
export function createContextExtension(options: ContextOptions) {
  const core = createCore();
  const config = defaultConfig(options.contextWindow, options.overrides);
  /**
   * 直前の request で見せた core と、そのとき acp-kernel が目印を割り当てた state。compress はモデルが見た
   * 目印の範囲を指すので、同じ写しと state に当てる。hook は commit できないので、state を残すのは compress のときだけで、
   * 目印は同じ並びの message に毎回同じように割り当てられる。
   */
  const lastSeen = new Map<number, { cores: CoreMessage[]; state: CompressionState }>();
  const stateOf = (value: JsonObject | null | undefined): CompressionState =>
    (value ?? createInitialState()) as unknown as CompressionState;
  /** acp-kernel の state には undefined の欄があり、Pi Durable の document は厳密な JSON しか受けないので、JSON を通して落とす。 */
  const toDoc = (state: CompressionState): JsonObject => JSON.parse(JSON.stringify(state)) as JsonObject;
  const tokens = (cores: readonly CoreMessage[]) => cores.reduce((sum, c) => sum + estimateTokensFast(c.text ?? ""), 0);
  const text = (value: string) => [{ type: "text" as const, text: value }];

  const compress = defineTool({
    name: "compress",
    description:
      "Fold finished ranges of this conversation into summaries you write. Cite ranges by the refs shown in the <acp> tags of the messages. The originals stay stored and decompress restores them.",
    parameters: obj({ ranges: arr(obj({ startRef: str(), endRef: str(), summary: str(), topic: opt(str()) }), { minItems: 1 }) }),
    execute: async (args, api, context) => {
      const seen = lastSeen.get(api.conversationId);
      if (seen === undefined) return { output: text("The context changed; call compress again after this turn."), isError: true };
      const applied = core.applyCompression({ ranges: args.ranges, messages: seen.cores, state: seen.state, config });
      if (applied.result.errors.length > 0) return { output: text(applied.result.errors.join("\n")), isError: true };
      await api.commit(async (tx) => {
        (await tx.doc(ContextDoc, api.conversationId)).state = toDoc(applied.state);
      }, context);
      const notes = [...applied.result.warnings, ...(applied.result.notes ?? [])];
      return {
        output: text(
          [`Folded ${applied.result.blocksCreated} range(s), ${applied.result.tokensCompressed} tokens.`, ...notes].join("\n"),
        ),
      };
    },
  });

  const decompress = defineTool({
    name: "decompress",
    description: "Restore a folded block (for example b3) so its original messages are visible again.",
    parameters: obj({ blockId: str() }),
    execute: async (args, api, context) => {
      const current = stateOf((await api.snapshot(ContextDoc, api.conversationId, context))?.state);
      const block = core.decompress(args.blockId, current);
      if (block === undefined) return { output: text(`No block ${args.blockId}`), isError: true };
      const next = deactivateBlock(current, [args.blockId]);
      // 明示して開いた block は、次の request で acp-kernel が畳み直さないよう印を付ける。
      for (const b of next.blocks) if (b.blockId === args.blockId) b.expanded = true;
      await api.commit(async (tx) => {
        (await tx.doc(ContextDoc, api.conversationId)).state = toDoc(next);
      }, context);
      return { output: text(`Restored ${args.blockId}; its ${block.directMessageIds.length} messages are visible from the next turn.`) };
    },
  });

  const searchContext = defineTool({
    name: "search_context",
    description: "Search the summaries of folded ranges.",
    parameters: obj({ query: str() }),
    replay: "safe",
    execute: async (args, api, context) => {
      const blocks = core.search(args.query, stateOf((await api.snapshot(ContextDoc, api.conversationId, context))?.state));
      return { output: text(blocks.map((b) => `${b.blockId}: ${b.topic ?? ""} ${b.summary}`).join("\n") || "no matches") };
    },
  });

  const status = defineTool({
    name: "acp_status",
    description: "Report how full the context is and what is folded.",
    parameters: obj({}),
    replay: "safe",
    execute: async (_args, api, context) => {
      const state = stateOf((await api.snapshot(ContextDoc, api.conversationId, context))?.state);
      const cores = lastSeen.get(api.conversationId)?.cores ?? [];
      return { output: text(JSON.stringify(core.status(state, tokens(cores), config))) };
    },
  });

  return defineExtension({
    name: "formica.context",
    tools: [compress, decompress, searchContext, status],
    hooks: [
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const projection = project(request.messages);
          const stored = await api.snapshot(ContextDoc, api.conversationId, context);
          const turn = core.processTurn({
            messages: projection.cores,
            state: stateOf(stored?.state),
            config,
            tokenCount: tokens(projection.cores),
            renderTags: "text-only",
          });
          lastSeen.set(api.conversationId, { cores: projection.cores, state: turn.state });
          return { messages: unproject(request.messages, projection, turn.messages) };
        },
      }),
    ],
  });
}
