import { describe, expect, it } from "vitest";
import { blocking, createReviewExtension, parseFindings } from "../src/extensions/review.ts";
import { createSubagentExtension, structuredAnswer } from "../src/extensions/subagent.ts";
import { fauxAssistantMessage, harnessWith } from "./helpers.ts";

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
});
