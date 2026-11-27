import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { describe, expect, it } from "vitest";
import { ContextDoc, createContextExtension, project, unproject } from "../src/extensions/context.ts";
import { fauxAssistantMessage, fauxToolCall, harnessWith } from "./helpers.ts";

const user = (text: string, timestamp: number): Message => ({ role: "user", content: text, timestamp });

describe("projection between Pi messages and acp-kernel", () => {
  it("returns the same messages when nothing is folded", () => {
    const messages: Message[] = [
      user("hello", 1),
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "a" } }], timestamp: 2 } as unknown as Message,
      { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "x" }], timestamp: 3 } as Message,
    ];
    const projection = project(messages);
    expect(unproject(messages, projection, projection.cores)).toEqual(messages);
  });

  it("drops a tool result whose call was folded away, and the call whose result was", () => {
    const messages: Message[] = [
      { role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], timestamp: 2 } as unknown as Message,
      { role: "toolResult", toolCallId: "c1", toolName: "read", content: [{ type: "text", text: "x" }], timestamp: 3 } as Message,
    ];
    const projection = project(messages);
    expect(unproject(messages, projection, projection.cores.slice(1))).toEqual([]);
    expect(unproject(messages, projection, projection.cores.slice(0, 1))).toEqual([]);
  });
});

describe("context extension", () => {
  it("folds a range the model cites into its summary and keeps the original stored", async () => {
    // 直近のトークン数による保護を外し、短い会話でも最初のやり取りを畳めるようにする。
    const h = await harnessWith({
      extensions: [createContextExtension({ contextWindow: 200_000, overrides: { preserveRecentTokens: 0 } })],
    });
    const seen: string[][] = [];
    const record = (ctx: { messages: readonly Message[] }) =>
      seen.push(ctx.messages.map((m) => (typeof m.content === "string" ? m.content : JSON.stringify(m.content))));
    try {
      // acp-kernel は会話の最初の依頼を畳まないので、畳む対象は二番目のやり取りにする。
      h.faux.setResponses([fauxAssistantMessage("ready")]);
      await (await h.root.submit({ type: "input", content: "start" }, context)).wait(context);
      h.faux.setResponses([
        (ctx) => {
          record(ctx);
          return fauxAssistantMessage("noted");
        },
      ]);
      // acp-kernel は 5000 文字より小さい範囲を畳まないので、最初の発言を長くする。
      const log = `the build uses pnpm\n${"build log line\n".repeat(500)}`;
      await (await h.root.submit({ type: "input", content: log }, context)).wait(context);
      // 直近の 5 件は畳めないので、最初のやり取りがそれより古くなるまで会話を続ける。
      for (const n of [1, 2, 3]) {
        h.faux.setResponses([fauxAssistantMessage(`ok ${n}`)]);
        await (await h.root.submit({ type: "input", content: `step ${n}` }, context)).wait(context);
      }
      h.faux.setResponses([
        (ctx) => {
          record(ctx);
          const visible = JSON.stringify(ctx.messages.filter((m) => m.role === "user" || m.role === "assistant"));
          // 目印は acp の tag の中だけから拾う。message の JSON にはほかの欄もあり、id や時刻の中の m と五桁の数字を拾うと、ないはずの目印を指す。
          const refs = [...visible.matchAll(/>(m\d{5})<\/acp>/g)].map((m) => m[1]!);
          return fauxAssistantMessage(
            fauxToolCall("compress", { ranges: [{ startRef: refs[2]!, endRef: refs[3]!, summary: "SUMMARY: pnpm is used for every build, and the long build log only repeated the same line." }] }),
            { stopReason: "toolUse" },
          );
        },
        (ctx) => {
          record(ctx);
          return fauxAssistantMessage("folded");
        },
      ]);
      await (await h.root.submit({ type: "input", content: "fold the first exchange" }, context)).wait(context);
      const last = seen.at(-1)!.join("\n");
      expect(last).toContain("SUMMARY: pnpm is used for every build, and the long build log only repeated the same line.");
      expect(last).not.toContain("the build uses pnpm");
      const state = await h.harness.snapshot(ContextDoc, h.root.id, context);
      expect(state?.state).not.toBeNull();
      // もとの発言は transcript に残っている。
      const { items } = await h.root.entries({ order: "ascending" }, 100, undefined, context);
      expect(JSON.stringify(items)).toContain("the build uses pnpm");

      // 畳んだ範囲は要約で探せ、どれだけ畳んだかを数えられ、開き直せば次の request で元の発言が見える。
      const toolText = (results: readonly { text: string }[]) => results.map((r) => r.text).join("\n");
      const found = toolText((await h.call([{ name: "search_context", args: { query: "pnpm build log" } }])).results);
      const blockId = /\b(b\d+):/.exec(found)?.[1];
      expect(blockId).toBeDefined();
      expect(found).toContain("SUMMARY: pnpm is used for every build");
      const status = JSON.parse(toolText((await h.call([{ name: "acp_status", args: {} }])).results)) as { activeBlocks: number; tokensCompressed: number };
      expect(status.activeBlocks).toBe(1);
      expect(status.tokensCompressed).toBeGreaterThan(0);
      expect(toolText((await h.call([{ name: "decompress", args: { blockId: blockId! } }])).results)).toContain(`Restored ${blockId!}`);
      h.faux.setResponses([
        (ctx) => {
          record(ctx);
          return fauxAssistantMessage("restored");
        },
      ]);
      await (await h.root.submit({ type: "input", content: "look again" }, context)).wait(context);
      expect(seen.at(-1)!.join("\n")).toContain("the build uses pnpm");
      expect(toolText((await h.call([{ name: "decompress", args: { blockId: "b999" } }])).results)).toContain("No block b999");
    } finally {
      await h.close();
    }
  });
});
