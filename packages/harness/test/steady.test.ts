import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { obj, str } from "@earendil-works/pi-schema";
import { JustBashEnv } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { CodingExtension } from "../src/extensions/coding.ts";
import { clip, MAX_RESULT_CHARS, REPEAT_LIMIT, SteadyExtension, trailingRepeats } from "../src/extensions/steady.ts";
import { fauxAssistantMessage, fauxToolCall, harnessWith } from "./helpers.ts";

const call = (name: string, args: Record<string, unknown>) => ({ role: "assistant", content: [{ type: "toolCall", id: Math.random().toString(36), name, arguments: args }] }) as unknown as Message;

describe("steady", () => {
  it("keeps the head and the tail of a long result, where the command and its errors are", () => {
    const text = `HEAD${"x".repeat(100_000)}TAIL`;
    const clipped = clip(text);
    expect(clipped.length).toBeLessThan(MAX_RESULT_CHARS + 200);
    expect(clipped.startsWith("HEAD")).toBe(true);
    expect(clipped.endsWith("TAIL")).toBe(true);
    expect(clipped).toContain("characters omitted");
    expect(clip("short")).toBe("short");
  });

  it("counts only the same tool with the same arguments, in a row, in any key order", () => {
    expect(trailingRepeats([call("read", { path: "a", limit: 1 }), call("read", { limit: 1, path: "a" })])).toEqual({ name: "read", count: 2 });
    expect(trailingRepeats([call("read", { path: "a" }), call("grep", { pattern: "x" }), call("read", { path: "a" })])).toEqual({ name: "read", count: 1 });
    expect(trailingRepeats([])).toBeUndefined();
  });

  it("cuts a huge result before the model sees it, and tells a model that repeats itself to change course", async () => {
    const huge = defineTool({
      name: "huge",
      description: "Return a lot of text",
      parameters: obj({ q: str() }),
      execute: () => Promise.resolve({ output: [{ type: "text" as const, text: "y".repeat(200_000) }] }),
    });
    const h = await harnessWith({ extensions: [defineExtension({ name: "huge", tools: [huge] }), SteadyExtension] });
    try {
      const seen: string[] = [];
      const repeat = Array.from({ length: REPEAT_LIMIT }, () => fauxAssistantMessage(fauxToolCall("huge", { q: "same" }), { stopReason: "toolUse" }));
      h.faux.setResponses([
        ...repeat.slice(0, 1),
        ...repeat.slice(1).map((step) => (ctx: { messages: readonly unknown[] }) => {
          seen.push(JSON.stringify(ctx.messages.at(-1)));
          return step;
        }),
        (ctx: { messages: readonly unknown[] }) => {
          seen.push(JSON.stringify(ctx.messages.at(-1)));
          return fauxAssistantMessage("done");
        },
      ]);
      await (await h.root.submit({ type: "input", content: "go" }, context)).wait(context);
      expect(seen.every((s) => s.length < MAX_RESULT_CHARS + 2_000)).toBe(true);
      // 割り込むのは三回目の同じ呼び出しのあとだけ。
      expect(seen.slice(0, -1).some((s) => s.includes("[formica]"))).toBe(false);
      expect(seen.at(-1)).toContain("same arguments 3 times in a row");
      // 割り込みはその request にだけ足し、会話の記録には残さない。
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      expect(JSON.stringify(items)).not.toContain("[formica]");
    } finally {
      await h.close();
    }
  });
});

describe("coding extension conventions", () => {
  it("puts the repository's AGENTS.md into the system prompt, below the role instructions", async () => {
    const env = new JustBashEnv();
    getOrThrow(await env.writeFile("AGENTS.md", "Run tests with npm test.\n", context));
    const h = await harnessWith({ extensions: [CodingExtension], env: () => env });
    try {
      let system = "";
      h.faux.setResponses([
        (ctx) => {
          // この版の pi-ai は system prompt も messages の中で渡す。
          system = JSON.stringify(ctx.messages);
          return fauxAssistantMessage("done");
        },
      ]);
      await (await h.root.submit({ type: "input", content: "go" }, context)).wait(context);
      expect(system).toContain("Run tests with npm test.");
      expect(system).toContain("those win");
    } finally {
      await h.close();
    }
  });

  it("cuts very long lines in grep results", async () => {
    const env = new JustBashEnv();
    getOrThrow(await env.writeFile("dist/app.min.js", `var needle=1;${"a".repeat(5_000)}\n`, context));
    const h = await harnessWith({ extensions: [CodingExtension], env: () => env });
    try {
      const { results } = await h.call([{ name: "grep", args: { pattern: "needle" } }]);
      expect(results[0]!.text.length).toBeLessThan(700);
      expect(results[0]!.text).toContain("line cut at 500 characters");
    } finally {
      await h.close();
    }
  });
});
