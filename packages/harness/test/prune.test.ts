import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { prune, PROTECTED_CHARS, PRUNE_BATCH_CHARS } from "../src/extensions/prune.ts";

let next = 0;
/** 一つのツール呼び出しと、その結果の二つの message。 */
function call(name: string, args: Record<string, unknown>, output: string, isError = false): Message[] {
  const id = `call-${next++}`;
  return [
    { role: "assistant", content: [{ type: "toolCall", id, name, arguments: args }] } as unknown as Message,
    { role: "toolResult", toolCallId: id, toolName: name, content: [{ type: "text", text: output }], isError } as unknown as Message,
  ];
}
const big = (c: string) => c.repeat(PRUNE_BATCH_CHARS + 1);
const filler = () => call("bash", { command: "npm test" }, "x".repeat(PROTECTED_CHARS + 1));
const textAt = (messages: readonly Message[], i: number) => ((messages[i] as unknown as { content: { text: string }[] }).content[0]!.text);

describe("ツールの結果の刈り込み", () => {
  it("あとで読み直したか書き換えたファイルの古い read と、何も見つからなかった検索を、新しい結果の外にあるものだけ外す", () => {
    const messages = [
      ...call("read", { path: "src/cart.ts" }, big("a")), // 1: あとで書き換えるので外す
      ...call("grep", { pattern: "zzz" }, "No matches found."), // 3: 何も見つからない
      ...call("read", { path: "src/other.ts" }, big("b")), // 5: 読み直さないので残す
      ...call("edit", { path: "src/cart.ts", edits: [] }, "Edited src/cart.ts"),
      ...filler(),
      ...call("read", { path: "src/cart.ts" }, "fresh"), // 守られている範囲
    ];
    const pruned = prune(messages)!;
    expect(textAt(pruned, 1)).toContain("src/cart.ts was read again or changed later");
    expect(textAt(pruned, 3)).toContain("this grep found nothing");
    expect(textAt(pruned, 5)).toBe(big("b"));
    expect(textAt(pruned, pruned.length - 1)).toBe("fresh");
    // 同じ messages なら毎回同じに外し、request の頭がそろう。
    expect(prune(messages)).toEqual(pruned);
  });

  it("外せる結果がまとまるまでは何もせず、守る範囲の中の結果も、誤りの結果も外さない", () => {
    expect(prune([...call("read", { path: "a.ts" }, "small"), ...filler(), ...call("read", { path: "a.ts" }, "again")])).toBeUndefined();
    const recent = [...call("read", { path: "a.ts" }, big("a")), ...call("read", { path: "a.ts" }, "again")];
    expect(prune(recent)).toBeUndefined();
    const failed = [...call("read", { path: "a.ts" }, big("e"), true), ...call("read", { path: "a.ts" }, "x"), ...filler()];
    expect(prune(failed)).toBeUndefined();
  });
});
