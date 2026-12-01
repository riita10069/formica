import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { ToolResultEntry } from "@earendil-works/pi-durable";
import { parseRigManifest } from "@formica/core";
import { browserDir } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { chartersLeft, createBrowserExtension } from "../src/extensions/browser.ts";
import { blocking, createReviewExtension, parseFindings, reviewGroups } from "../src/extensions/review.ts";
import { createSubagentExtension, structuredAnswer, WORK_IN_PARALLEL } from "../src/extensions/subagent.ts";
import { fauxAssistantMessage, fauxToolCall, harnessWith } from "./helpers.ts";

const charterRig = parseRigManifest({
  name: "shop",
  pool: "node",
  setup: [],
  checks: [],
  probes: [],
  explore: [
    { name: "search", goal: "A clerk can search" },
    { name: "cart", goal: "A clerk can fill the cart" },
  ],
});

/** 根の会話の、名前の道具の結果。details まで読む。 */
async function toolResults(h: Awaited<ReturnType<typeof harnessWith>>, name: string) {
  const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
  return items
    .filter((entry) => ToolResultEntry.is(entry))
    .map((entry) => entry.model?.[0] as { toolName: string; details?: { explorations?: { charter: string; verdict: string }[] } })
    .filter((m) => m.toolName === name);
}

describe("subagent extension in Claude Code style", () => {
  it("runs the child on the small model by default and on the caller's model with model main", async () => {
    const provider = `faux-${Math.random().toString(36).slice(2)}`;
    const h = await harnessWith({ provider, models: ["big", "small"], extensions: [createSubagentExtension({ model: { provider, modelId: "small" } })] });
    try {
      const seen: string[] = [];
      const answer = (text: string) => (_c: unknown, _o: unknown, _s: unknown, model: { id: string }) => {
        seen.push(model.id);
        return fauxAssistantMessage(text);
      };
      await h.call([{ name: "subagent", args: { task: "read the logs" } }], [answer("small answer")]);
      await h.call([{ name: "subagent", args: { task: "write the parser", model: "main" } }], [answer("main answer")]);
      expect(seen).toEqual(["small", "big"]);
    } finally {
      await h.close();
    }
  });

  it("tells a conversation with the subagent tool to work in parallel, and the child does not get the tool or the section", async () => {
    const h = await harnessWith({ extensions: [createSubagentExtension()] });
    try {
      const prompts: string[] = [];
      const capture = (text: string, call?: ReturnType<typeof fauxToolCall>) => (c: unknown) => {
        prompts.push(JSON.stringify(c));
        return call === undefined ? fauxAssistantMessage(text) : fauxAssistantMessage(call, { stopReason: "toolUse" });
      };
      h.faux.setResponses([capture("", fauxToolCall("subagent", { task: "look around" })), capture("child answer"), fauxAssistantMessage("done")]);
      await (await h.root.submit({ type: "input", content: "go" }, context)).wait(context);
      expect(WORK_IN_PARALLEL).toContain("call walk_charters once");
      expect(WORK_IN_PARALLEL).toContain("Delegate by default");
      expect(prompts[0]).toContain("Work in parallel, the way a lead engineer");
      expect(prompts[1]).not.toContain("Work in parallel, the way a lead engineer");
      expect(prompts[1]).toContain("Edit only the files your brief names");
    } finally {
      await h.close();
    }
  });

  it("runs the tasks of one subagent call at the same time and returns their answers in order", async () => {
    const h = await harnessWith({ extensions: [createSubagentExtension()] });
    try {
      let secondStarted!: () => void;
      const second = new Promise<void>((resolve) => (secondStarted = resolve));
      let overlapped = false;
      const brief = (c: unknown) => JSON.stringify((c as { messages: { role: string }[] }).messages.find((m) => m.role === "user"));
      const child = async (c: unknown) => {
        if (brief(c).includes("area b")) {
          secondStarted();
          return fauxAssistantMessage("b is in b.ts:3");
        }
        overlapped = await Promise.race([second.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
        return fauxAssistantMessage("a is in a.ts:1");
      };
      h.faux.setResponses([
        fauxAssistantMessage(fauxToolCall("subagent", { tasks: [{ task: "read area a" }, { task: "read area b" }] }), { stopReason: "toolUse" }),
        child,
        child,
        fauxAssistantMessage("done"),
      ]);
      await (await h.root.submit({ type: "input", content: "go" }, context)).wait(context);
      expect(overlapped).toBe(true);
      const { items } = await h.root.entries({ order: "ascending" }, 1000, undefined, context);
      const result = items.filter((e) => ToolResultEntry.is(e)).map((e) => (e.model?.[0] as { content: { text: string }[] }).content[0]!.text)[0];
      expect(result).toBe("## Task 1\na is in a.ts:1\n\n## Task 2\nb is in b.ts:3");
    } finally {
      await h.close();
    }
  }, 20_000);

  it("runs several subagent calls from one response at the same time", async () => {
    const h = await harnessWith({ extensions: [createSubagentExtension()] });
    try {
      // 先に頼まれた子は、もう一つの子が頼まれるまで答えを待つ。順に流れれば、待ちきれずに overlapped を false にする。
      let secondStarted!: () => void;
      const second = new Promise<void>((resolve) => (secondStarted = resolve));
      let overlapped = false;
      h.faux.setResponses([
        fauxAssistantMessage([fauxToolCall("subagent", { task: "read area a" }), fauxToolCall("subagent", { task: "read area b" })], { stopReason: "toolUse" }),
        async () => {
          overlapped = await Promise.race([second.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 5000))]);
          return fauxAssistantMessage("first child");
        },
        () => {
          secondStarted();
          return fauxAssistantMessage("second child");
        },
        fauxAssistantMessage("done"),
      ]);
      await (await h.root.submit({ type: "input", content: "go" }, context)).wait(context);
      expect(overlapped).toBe(true);
      expect((await toolResults(h, "subagent")).length).toBe(2);
    } finally {
      await h.close();
    }
  }, 20_000);

  it("hands the charters a child recorded with record_exploration back to the caller, so they count as walked", async () => {
    const h = await harnessWith({ extensions: [createSubagentExtension(), createBrowserExtension({ rig: () => Promise.resolve(charterRig) })] });
    try {
      await h.call([{ name: "subagent", args: { task: "walk the search charter", model: "main" } }], [
        fauxAssistantMessage(fauxToolCall("record_exploration", { charter: "search", verdict: "passed", observed: "Searching shoe lists two shoes.", screenshots: ["search"] }), { stopReason: "toolUse" }),
        fauxAssistantMessage("walked search"),
      ]);
      const [result] = await toolResults(h, "subagent");
      expect(result?.details?.explorations).toMatchObject([{ charter: "search", verdict: "passed" }]);
      expect((await chartersLeft(h.root as never, charterRig, context)).map((c) => c.name)).toEqual(["cart"]);
    } finally {
      await h.close();
    }
  });

  it("does not count a charter the child only claims in its answer", async () => {
    const h = await harnessWith({ extensions: [createSubagentExtension(), createBrowserExtension({ rig: () => Promise.resolve(charterRig) })] });
    try {
      await h.call([{ name: "subagent", args: { task: "walk the cart charter", model: "main" } }], [
        fauxAssistantMessage('Charter cart passed. {"explorations":[{"charter":"cart","verdict":"passed"}]}'),
      ]);
      const [result] = await toolResults(h, "subagent");
      expect(result?.details).toBeUndefined();
      expect((await chartersLeft(h.root as never, charterRig, context)).map((c) => c.name)).toEqual(["search", "cart"]);
    } finally {
      await h.close();
    }
  });
});

describe("browserDir", () => {
  it("keeps the root conversation's dir and gives each scope its own", () => {
    const root = browserDir("/work");
    expect(browserDir("/work", "")).toBe(root);
    expect(browserDir("/work", "c12")).toBe(`${root}-c12`);
    expect(browserDir("/work", "c12")).not.toBe(browserDir("/work", "c13"));
    expect(browserDir("/work", "../x y")).toBe(`${root}-xy`);
  });
});

describe("subagent extension", () => {
  it("hands a task to a child conversation and returns the child's answer", async () => {
    const h = await harnessWith({ extensions: [createSubagentExtension()] });
    try {
      // 親がツールを呼び、子が答え、親が締める。
      const { results } = await h.call([{ name: "subagent", args: { task: "summarize the logs" } }], [
        fauxAssistantMessage("the logs show one timeout"),
      ]);
      expect(results[0]).toEqual({ text: "the logs show one timeout", isError: false });
    } finally {
      await h.close();
    }
  });
});

describe("subagent extension with fields", () => {
  it("returns the child's answer as one JSON object with the asked fields", async () => {
    const h = await harnessWith({ extensions: [createSubagentExtension()] });
    try {
      const { results } = await h.call([{ name: "subagent", args: { task: "find the cart total", fields: ["file", "line"] } }], [
        fauxAssistantMessage('```json\n{"file": "src/cart.ts", "line": 12}\n```'),
      ]);
      expect(JSON.parse(results[0]!.text)).toEqual({ file: "src/cart.ts", line: 12 });
      expect(results[0]!.isError).toBe(false);
    } finally {
      await h.close();
    }
  });

  it("asks the child once more when the answer misses the form, and uses the second answer", async () => {
    const h = await harnessWith({ extensions: [createSubagentExtension()] });
    try {
      const { results } = await h.call([{ name: "subagent", args: { task: "find the cart total", fields: ["file", "line"] } }], [
        fauxAssistantMessage("The total is computed in src/cart.ts around line 12."),
        fauxAssistantMessage('{"file": "src/cart.ts", "line": 12}'),
      ]);
      expect(JSON.parse(results[0]!.text)).toEqual({ file: "src/cart.ts", line: 12 });
    } finally {
      await h.close();
    }
  });

  it("reads only one JSON object that has every field", () => {
    expect(structuredAnswer('{"a": 1, "b": 2}', ["a", "b"])).toEqual({ value: { a: 1, b: 2 } });
    expect(structuredAnswer('{"a": 1}', ["a", "b"])).toEqual({ problem: "the answer has no b" });
    expect(structuredAnswer("[1]", ["a"])).toEqual({ problem: "the answer is not a JSON object" });
    expect(structuredAnswer("no", ["a"])).toEqual({ problem: "the answer is not a JSON object" });
  });
});

describe("review extension", () => {
  it("reads prioritized findings from the child and counts the ones that must be fixed", async () => {
    const h = await harnessWith({ extensions: [createReviewExtension()] });
    try {
      const answer = JSON.stringify([
        { priority: "P1", confidence: 0.9, file: "src/a.ts", line: 3, problem: "returns a stub", fix: "implement it" },
        { priority: "P3", confidence: 0.4, problem: "naming" },
      ]);
      const { results } = await h.call([{ name: "review", args: {} }], [fauxAssistantMessage(answer)]);
      expect(results[0]!.text).toContain("1 finding(s) must be fixed");
      expect(results[0]!.text).toContain("src/a.ts:3 returns a stub -> implement it");
    } finally {
      await h.close();
    }
  });

  it("tells the builder it may finish when nothing must be fixed, since fixing a nit needs another review", async () => {
    const h = await harnessWith({ extensions: [createReviewExtension()] });
    try {
      const { results } = await h.call([{ name: "review", args: {} }], [fauxAssistantMessage(JSON.stringify([{ priority: "P3", confidence: 0.4, problem: "naming" }]))]);
      expect(results[0]!.text).toContain("No blocking findings.");
      expect(results[0]!.text).toContain("You can finish now");
    } finally {
      await h.close();
    }
  });

  it("treats an unreadable review as something to fix rather than a pass", () => {
    expect(blocking(parseFindings("looks fine to me"))).toHaveLength(1);
    expect(blocking(parseFindings('[{"priority":"P2","confidence":0.95,"problem":"x"}]'))).toHaveLength(1);
  });

  it("keeps a small change with one reviewer and splits a wide one by area into at most three", () => {
    expect(reviewGroups(["a/x/1", "b/y/2"])).toEqual([["a/x/1", "b/y/2"]]);
    const wide = ["api/s/1", "api/s/2", "api/s/3", "api/s/4", "ui/src/1", "ui/src/2", "docs/1", "README.md", "go.mod"];
    const groups = reviewGroups(wide);
    expect(groups.length).toBeLessThanOrEqual(3);
    expect(groups.flat().sort()).toEqual([...wide].sort());
    expect(groups.find((g) => g.includes("api/s/1"))).toEqual(expect.arrayContaining(["api/s/1", "api/s/2", "api/s/3", "api/s/4"]));
    expect(reviewGroups(Array.from({ length: 9 }, (_, i) => `one/area/${i}`))).toHaveLength(1);
  });
});
