import { describe, expect, it } from "vitest";
import { blocking, createReviewExtension, parseFindings } from "../src/extensions/review.ts";
import { createSubagentExtension } from "../src/extensions/subagent.ts";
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

  it("treats an unreadable review as something to fix rather than a pass", () => {
    expect(blocking(parseFindings("looks fine to me"))).toHaveLength(1);
    expect(blocking(parseFindings('[{"priority":"P2","confidence":0.95,"problem":"x"}]'))).toHaveLength(1);
  });
});
