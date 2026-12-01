import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Message } from "@earendil-works/pi-ai";
import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { obj, str } from "@earendil-works/pi-schema";
import { JustBashEnv } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { CodingExtension, DEFAULT_BASH_TIMEOUT_SECONDS } from "../src/extensions/coding.ts";
import { clip, MAX_RESULT_CHARS, OPERATING, promisedMore, REPEAT_LIMIT, STOP_NUDGE, SteadyExtension, trailingErrors, trailingRepeats } from "../src/extensions/steady.ts";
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
    // 見回りごとの user の発言をまたいでは数えない。何も変わらない見回りが同じ一覧を読むのは正しい動き (riita10069/formica#6)。
    const patrol = { role: "user", content: "Patrol: list the issues" } as unknown as Message;
    const list = () => call("github_list_issues", { repo: "acme/shop" });
    expect(trailingRepeats([patrol, list(), patrol, list(), patrol, list(), patrol, list()])).toEqual({ name: "github_list_issues", count: 1 });
    expect(trailingRepeats([patrol, list(), list(), list()])).toEqual({ name: "github_list_issues", count: 3 });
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

describe("steady の秘密の伏せ方", () => {
  const token = ["ghp_", "R8f3kQz9LmN2pX7vT4wY6sB1cD5eF0gH9jK2"].join("");

  it("どの道具の結果も、モデルに見せる output の秘密を伏せて知らせ、harness が読む details は変えない", async () => {
    const env = new JustBashEnv();
    getOrThrow(await env.writeFile(".env", `GITHUB_TOKEN=${token}\nPORT=3000\n`, context));
    const leaky = defineTool({
      name: "leaky",
      description: "Return a secret in both channels",
      parameters: obj({ q: str() }),
      execute: () => Promise.resolve({ output: [{ type: "text" as const, text: `found ${token}` }], details: { raw: "kept-for-the-harness" } }),
    });
    const h = await harnessWith({ extensions: [CodingExtension, defineExtension({ name: "leaky", tools: [leaky] }), SteadyExtension], env: () => env });
    try {
      const { results } = await h.call([{ name: "bash", args: { command: "cat .env" } }, { name: "leaky", args: { q: "x" } }, { name: "bash", args: { command: "echo clean" } }]);
      expect(results[0]!.text).not.toContain(token);
      expect(results[0]!.text).toContain("GITHUB_TOKEN=[redacted github-token]");
      expect(results[0]!.text).toContain("PORT=3000");
      expect(results[0]!.text).toContain("[formica] removed 1 secret-looking value(s) from this text.");
      expect(results[1]!.text).toBe("found [redacted github-token]\n[formica] removed 1 secret-looking value(s) from this text.");
      // 秘密の無い結果は変えない。
      expect(results[2]!.text).not.toContain("[formica]");
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      expect(JSON.stringify(items)).toContain("kept-for-the-harness");
      expect(JSON.stringify(items)).not.toContain(token);
    } finally {
      await h.close();
    }
  });

  it("切る前に伏せるので、切れ目にかかる秘密も残らない", async () => {
    const long = defineTool({
      name: "long",
      description: "Return a long text with a secret near the cut",
      parameters: obj({ q: str() }),
      execute: () => Promise.resolve({ output: [{ type: "text" as const, text: `${"a ".repeat(11_990)}${token}${" b".repeat(12_000)}` }] }),
    });
    const h = await harnessWith({ extensions: [defineExtension({ name: "long", tools: [long] }), SteadyExtension] });
    try {
      const { results } = await h.call([{ name: "long", args: { q: "x" } }]);
      expect(results[0]!.text).not.toMatch(/ghp_[A-Za-z0-9]{4,}/);
      expect(results[0]!.text).toContain("characters omitted");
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

  it("stops a bash command without a timeout at the default limit, and keeps a longer one the model asks for", async () => {
    const env = new JustBashEnv();
    const timeouts: (number | undefined)[] = [];
    const exec = env.exec.bind(env);
    env.exec = (command, options, ctx) => {
      timeouts.push(options?.timeout);
      return exec(command, options, ctx);
    };
    const h = await harnessWith({ extensions: [CodingExtension], env: () => env });
    try {
      await h.call([{ name: "bash", args: { command: "echo hi" } }, { name: "bash", args: { command: "echo long", timeout: 1800 } }]);
      expect(timeouts).toEqual([DEFAULT_BASH_TIMEOUT_SECONDS, 1800]);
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

describe("steady autonomy", () => {
  const say = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] }) as never;
  const result = (toolName: string, isError: boolean) => ({ role: "toolResult", toolName, toolCallId: "x", isError, content: [] }) as unknown as Message;

  it("tells an answer that promises more work from one that is done", () => {
    expect(promisedMore(say("I found the bug. I'll run the tests next."))).toBe(true);
    expect(promisedMore(say("Let me check the other call sites:"))).toBe(true);
    expect(promisedMore(say(""))).toBe(true);
    expect(promisedMore(say("Fixed the search and ran npm test: 12 passed."))).toBe(false);
    expect(promisedMore({ role: "assistant", content: [{ type: "text", text: "I'll read it." }, { type: "toolCall", id: "1", name: "read", arguments: {} }] } as never)).toBe(false);
  });

  it("counts failures of the same tool in a row, whatever the arguments", () => {
    expect(trailingErrors([result("bash", true), result("bash", true), result("bash", true)])).toEqual({ name: "bash", count: 3 });
    expect(trailingErrors([result("bash", true), result("read", false)])).toBeUndefined();
    expect(trailingErrors([result("read", true), result("bash", true)])).toEqual({ name: "bash", count: 1 });
  });

  it("sends a run that stopped on a promise back to work, at most twice, and gives every role the operating rules", async () => {
    const h = await harnessWith({ extensions: [SteadyExtension] });
    try {
      let system = "";
      h.faux.setResponses([
        (ctx) => {
          system = JSON.stringify(ctx.messages);
          return fauxAssistantMessage("I'll look at the tests next.");
        },
        fauxAssistantMessage("Let me check once more."),
        fauxAssistantMessage("I will keep going."),
        fauxAssistantMessage("unused"),
      ]);
      await (await h.root.submit({ type: "input", content: "go" }, context)).wait(context);
      expect(system).toContain(OPERATING.split("\n")[0]);
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      const nudges = JSON.stringify(items).split(STOP_NUDGE.slice(0, 40)).length - 1;
      expect(nudges).toBe(2);
      expect(h.faux.getPendingResponseCount()).toBe(1);
    } finally {
      await h.close();
    }
  });
});
