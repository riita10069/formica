import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import { DEFAULT_CONFIGS } from "../../packages/harness/src/roles/prompts.ts";

type Messages = { role: string; content: string }[];
type PromptModule = {
  instructions(role: string): string;
  judge(context: { vars: Record<string, string> }): Messages;
  triage(context: { vars: Record<string, string> }): Messages;
  qa(context: { vars: Record<string, string> }): Messages;
};

describe("the Promptfoo prompts", () => {
  it("try the instructions the roles actually read, so changing a role's prompt changes what is tried", async () => {
    const path = "../../fixed-layer/examples/promptfoo/prompts.mjs";
    const prompts = (await import(/* @vite-ignore */ path)) as PromptModule;
    const fixed = (role: string) => readFile(new URL(`../../fixed-layer/examples/prompts/${role}.md`, import.meta.url), "utf8").then((t) => t.trim());
    expect(prompts.judge({ vars: { scenario: "s", observations: "o" } })[0]).toEqual({ role: "system", content: await fixed("judge") });
    expect(prompts.qa({ vars: { spec: "x" } })[0]).toEqual({ role: "system", content: await fixed("qa") });
    expect(prompts.triage({ vars: { event: "e" } })[0]).toEqual({ role: "system", content: await fixed("triage") });
    // 固定層の例は、harness の既定と同じ文から始める。
    expect(await fixed("triage")).toBe(DEFAULT_CONFIGS.triage.instructions);
  });
});
