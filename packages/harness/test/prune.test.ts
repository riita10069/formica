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
const big = (c: string) => c.repeat(PRUNE_BATCH_CHARS);
const filler = () => call("bash", { command: "npm test" }, "x".repeat(PROTECTED_CHARS + 2 * PRUNE_BATCH_CHARS));
const textAt = (messages: readonly Message[], i: number) => (messages[i] as unknown as { content: { text: string }[] }).content[0]!.text;

describe("ツールの結果の刈り込み", () => {
  it("あとで丸ごと読み直したか書き換えたファイルの古い read と、何も見つからなかった検索を外し、ほかの範囲の read では外さない", () => {
    const messages = [
      ...call("read", { path: "src/cart.ts" }, big("a")), // 1: あとで書き換えるので外す
      ...call("grep", { pattern: "zzz" }, "No matches found."), // 3: 何も見つからない
      ...call("read", { path: "src/big.ts", offset: 1, limit: 400 }, big("b")), // 5: ほかの範囲を読んでも外さない
      ...call("edit", { path: "src/cart.ts", edits: [] }, "Edited src/cart.ts"),
      // 範囲を決めない read でも、outline しか返らなければ、前の範囲を読み直したことにはならない。
      ...call("read", { path: "src/big.ts" }, "export function total()  (line 120)\nexport class Cart  (line 300)"),
      ...call("read", { path: "src/big.ts", offset: 401, limit: 400 }, "later lines"),
      ...filler(),
    ];
    const pruned = prune(messages)!;
    expect(textAt(pruned, 1)).toContain("src/cart.ts was read again whole or changed later");
    expect(textAt(pruned, 3)).toContain("this grep found nothing");
    expect(textAt(pruned, 5)).toBe(big("b"));
  });

  it("切れ目より前の結果は切れ目より前の messages だけで決め、あとに読み直しが来ても切れ目が進むまで request の頭を変えない", () => {
    const head = [...call("read", { path: "src/a.ts" }, big("a")), ...filler()];
    const whole = "1:ab12|const a = 1;\n2:cd34|const b = 2;";
    const first = prune(head);
    // 切れ目のあとで同じファイルを読み直しても、切れ目の前の結果は変わらない。
    const later = prune([...head, ...call("read", { path: "src/a.ts" }, whole)]);
    expect(later?.slice(0, head.length) ?? head).toEqual(first?.slice(0, head.length) ?? head);
    expect(textAt(later ?? head, 1)).toBe(big("a"));
  });

  it("守る範囲を越えるまでは何もせず、誤りの結果も外さない", () => {
    expect(prune([...call("read", { path: "a.ts" }, "small"), ...call("read", { path: "a.ts" }, "again")])).toBeUndefined();
    const failed = [...call("read", { path: "a.ts" }, big("e"), true), ...call("read", { path: "a.ts" }, "x"), ...filler()];
    expect(prune(failed)).toBeUndefined();
  });

  it("守る文字数とまとめて外す幅を、Agent の YAML の extensionSettings の値で替える", () => {
    const messages = [...call("grep", { pattern: "zzz" }, "No matches found."), ...call("bash", { command: "npm test" }, "x".repeat(3_000))];
    // 既定の幅では、この短い会話は何も外さない。
    expect(prune(messages)).toBeUndefined();
    const pruned = prune(messages, { protectedChars: 1_000, batchChars: 1_000 })!;
    expect(textAt(pruned, 1)).toContain("this grep found nothing");
  });
});
