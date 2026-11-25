import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, GenerationTask, hook, ToolTask, type ToolExecutionResult } from "@earendil-works/pi-durable";

/** 一つの結果がモデルに見せる文字数の上限。Pi の bash の 50KB と同じ桁にし、MCP や GitHub の大きな応答で context を埋めない。 */
export const MAX_RESULT_CHARS = 40_000;
/** 同じ道具を同じ引数で続けて呼んだら、この回数で割り込む。OpenHands は同じ動きと誤りが 3 回で行き詰まりと見る。 */
export const REPEAT_LIMIT = 3;

type Part = { type: string; text?: string; id?: string; name?: string; arguments?: unknown };

/** 先頭と末尾を残して真ん中を省く。誤りの多くは末尾に出て、何の出力かは先頭で分かる。 */
export function clip(text: string, limit = MAX_RESULT_CHARS): string {
  if (text.length <= limit) return text;
  const head = Math.floor(limit * 0.6);
  const tail = limit - head;
  return `${text.slice(0, head)}\n[... ${text.length - limit} characters omitted; narrow the request to see them ...]\n${text.slice(-tail)}`;
}

/** 引数の並びが違っても同じ呼び出しと見る。 */
function stable(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`;
  if (value !== null && typeof value === "object") {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((value as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * 末尾から数えて、同じ道具を同じ引数で続けて呼んだ回数。ほかの呼び出しが挟まれば数え直す。モデルが新しい情報を得ないまま
 * 同じことを繰り返していることを見つけるため。
 */
export function trailingRepeats(messages: readonly Message[]): { readonly name: string; readonly count: number } | undefined {
  const calls: string[] = [];
  const names: string[] = [];
  for (const message of messages) {
    if (message.role !== "assistant") continue;
    for (const part of message.content as Part[]) {
      if (part.type !== "toolCall") continue;
      calls.push(`${part.name ?? ""} ${stable(part.arguments ?? {})}`);
      names.push(part.name ?? "");
    }
  }
  const last = calls.at(-1);
  if (last === undefined) return undefined;
  let count = 0;
  for (let i = calls.length - 1; i >= 0 && calls[i] === last; i--) count++;
  return { name: names.at(-1)!, count };
}

/** 最後のツールの結果に注意書きを足した messages。この request にだけ付け、記録は変えない。 */
function remind(messages: readonly Message[], note: string): readonly Message[] | undefined {
  const last = messages.at(-1);
  if (last?.role !== "toolResult") return undefined;
  const content = [...(last.content as Part[]), { type: "text", text: note }];
  return [...messages.slice(0, -1), { ...last, content } as Message];
}

/**
 * steady の extension。どの役割でも、長く一人で動くエージェントが崩れやすいところを支える。
 * ツールの結果は先頭と末尾を残して上限で切り、同じ呼び出しを繰り返していれば、次の request でやめるよう割り込む。
 * 割り込みはその request の messages にだけ足すので、会話の記録は変わらず、モデルが別の道を選べば消える。
 */
export const SteadyExtension = defineExtension({
  name: "formica.steady",
  hooks: [
    hook(ToolTask, {
      afterTool: (_call, result) => {
        if (result.output === undefined) return undefined;
        let changed = false;
        const output = result.output.map((part) => {
          if (part.type !== "text" || part.text.length <= MAX_RESULT_CHARS) return part;
          changed = true;
          return { ...part, text: clip(part.text) };
        });
        return changed ? ({ ...result, output } satisfies ToolExecutionResult) : undefined;
      },
    }),
    hook(GenerationTask, {
      beforeRequest: ({ messages }) => {
        const repeats = trailingRepeats(messages);
        if (repeats === undefined || repeats.count < REPEAT_LIMIT) return undefined;
        const replaced = remind(
          messages,
          `[formica] You have called ${repeats.name} with the same arguments ${repeats.count} times in a row and keep getting the same kind of result. ` +
            "Do not call it again with those arguments. Change the arguments, use another tool, or stop and say what blocks you.",
        );
        return replaced === undefined ? undefined : { messages: replaced };
      },
    }),
  ],
});
