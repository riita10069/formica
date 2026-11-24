import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { applyBacklogEntry, type BacklogItem } from "../src/roles/backlog.ts";
import { HARNESS_SETTINGS } from "../src/roles/common.ts";
import { overBudget } from "../src/roles/inner-loop.ts";
import { scrub } from "../src/roles/judge.ts";

describe("the Inner Loop's limits", () => {
  const budget = exampleRules.budgets.task;
  const fine = { cost: 0, builds: 0, rounds: 0 };

  it("keeps going while the task is within its budget", () => {
    expect(overBudget(exampleRules, fine)).toBeUndefined();
  });

  it("returns the task to the PM once the money, the builder runs or the judge rounds run out", () => {
    expect(overBudget(exampleRules, { ...fine, cost: budget.maxCostUsd + 0.01 })).toContain("USD");
    expect(overBudget(exampleRules, { ...fine, builds: budget.maxBuilderRuns })).toContain("builder ran");
    expect(overBudget(exampleRules, { ...fine, rounds: budget.maxJudgeRounds + 1 })).toContain("judge was asked");
  });

  it("stops when the fixed layer flips the Inner Loop's switch", () => {
    expect(overBudget({ ...exampleRules, stop: { all: false, inner: true, outer: false, meta: false } }, fine)).toContain("stopped by the fixed layer");
  });
});

describe("the judge's critique", () => {
  it("never carries the scenario's own words back to the builder", () => {
    const scenarios = [{ name: "Search finds products by name", steps: ["Given the catalog has a red mug", "When I search for mug"] }];
    const critique = "Search finds products by name failed. When I search for mug the CLI printed nothing.";
    const out = scrub(critique, scenarios);
    expect(out).not.toContain("Search finds products by name");
    expect(out).not.toContain("When I search for mug");
    expect(out).toContain("the CLI printed nothing");
  });
});

describe("the backlog after a pull request is closed", () => {
  const item = (): BacklogItem => ({ key: "acme/shop#1", kind: "feature", title: "search", summary: "", status: "running", repo: "acme/shop", specKey: "specs/1.md", touches: [], dependsOn: [], taskId: 4, attempts: 1 });

  it("waits for the harness to improve instead of fixing the product by hand, then starts again from the spec", () => {
    const items = [item()];
    applyBacklogEntry(items, { kind: "formica.pr-closed", data: { taskId: 4 } });
    expect(items[0]).toMatchObject({ status: "waiting-harness" });
    applyBacklogEntry(items, { kind: "formica.harness-improved" });
    expect(items[0]).toMatchObject({ status: "new" });
    expect(items[0]!.specKey).toBeUndefined();
  });

  it("leaves other items alone", () => {
    const items = [item()];
    applyBacklogEntry(items, { kind: "formica.pr-closed", data: { taskId: 99 } });
    applyBacklogEntry(items, { kind: "formica.harness-improved" });
    expect(items[0]).toMatchObject({ status: "running", specKey: "specs/1.md" });
  });
});

describe("the harness settings every role shares", () => {
  it("continues after a failed run and keeps compaction as the last resort behind acp-kernel", () => {
    expect(HARNESS_SETTINGS.afterFailedRun).toBe("continue");
    expect(HARNESS_SETTINGS.retry.maxRetries).toBeGreaterThan(0);
    expect(HARNESS_SETTINGS.compaction).toEqual({ enabled: true, reserveTokens: 8_192, backgroundTokens: 0 });
  });
});
