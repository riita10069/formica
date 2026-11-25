import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { applyBacklogEntry, slackPostFacts, specChangeRefusal, statusChangeRefusal, type BacklogItem } from "../src/roles/backlog.ts";
import { HARNESS_SETTINGS } from "../src/roles/common.ts";
import { afterBuild, MAX_CONSECUTIVE_FAILURES, overBudget, statusAfterTask } from "../src/roles/inner-loop.ts";
import { tail } from "../src/checks.ts";
import { critiqueReason, judgePrefix, loadScenarios, rigOf, scrub, stepValues, verdictRefusal } from "../src/roles/judge.ts";
import { reserveScenarioNames } from "../src/roles/qa.ts";
import { MemoryObjectStore } from "@formica/core";
import { spentToday } from "../src/roles/outer.ts";
import { ownedCost } from "../src/remote.ts";
import type { SessionDirectory } from "@formica/core";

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

  it("puts a task the stop switch returned back where it can run again, instead of failing it", () => {
    expect(statusAfterTask({ specKey: "specs/1.md" }, "returned", true)).toBe("spec");
    expect(statusAfterTask({}, "returned", true)).toBe("new");
    expect(statusAfterTask({ specKey: "specs/1.md" }, "returned", false)).toBe("failed");
    expect(statusAfterTask({}, "merged", false)).toBe("done");
    // 走っている間に人間が PR を閉じた項目は、改善を待つ印を残す。
    expect(statusAfterTask({ status: "waiting-harness" }, "returned", false)).toBe("waiting-harness");
    expect(statusAfterTask({ status: "waiting-harness" }, "returned", true)).toBe("waiting-harness");
  });

  it("stops when the fixed layer flips the Inner Loop's switch", () => {
    expect(overBudget({ ...exampleRules, stop: { all: false, inner: true, outer: false, meta: false } }, fine)).toContain("stopped by the fixed layer");
  });
});

describe("the judge's critique", () => {
  it("removes the scenario's words and values even when the case, spacing or quotes differ", () => {
    const scenarios = [{ name: "Search finds products by name", steps: ['Given the catalog has a "red mug"', 'When I search for "mug"'] }];
    const out = scrub(`SEARCH  finds products by name failed. when i search for 'mug' the CLI printed red mug, expected "Found: 2"`, scenarios, ["Found: 2"]);
    expect(out.toLowerCase()).not.toContain("search finds");
    expect(out.toLowerCase()).not.toContain("mug");
    expect(out).not.toContain("Found: 2");
  });

  it("removes values a step definition takes from outside quotes, as when a probe echoes the path it was given", () => {
    const scenarios = [{ name: "Discounts apply at checkout", steps: ["When I GET /cart/discount", "Then the status is 200"] }];
    const values = stepValues(scenarios, [{ pattern: "^When I GET (\\S+)$", probe: "http", args: ["$1"] }]);
    expect(values).toContain("/cart/discount");
    expect(scrub("- the http probe observed exit 0, status 404, output: Cannot GET /cart/discount", scenarios, values)).not.toContain("/cart/discount");
  });

  it("reads only the task and regression scenarios, never the scoring ones a request names", () => {
    expect(judgePrefix("holdout/tasks/acme/shop/acme/shop#1/")).toBe("holdout/tasks/acme/shop/acme/shop#1/");
    expect(judgePrefix("holdout/regression/1/")).toBe("holdout/regression/1/");
    expect(judgePrefix("holdout/scoring/acme/shop/acme/shop#1/")).toBe("holdout/none/");
    expect(judgePrefix("holdout/tasks/../scoring/x/")).toBe("holdout/none/");
    expect(judgePrefix(undefined)).toBe("holdout/none/");
  });

  it("leaves the product's output out, since the product can encode the scenario's values in it", () => {
    const reason = "the search probe observed exit 1, status 404, output: L2NhcnQvZGlzY291bnQ=";
    // exit code と status も製品が決めるので、値を数に変えて運べる。probe の名前だけを残す。
    expect(critiqueReason(reason)).toBe("the search probe did not observe what the scenario expects");
    expect(critiqueReason("the search probe observed exit 65")).not.toContain("65");
    expect(critiqueReason("exit 1")).toBe("a step did not observe what the scenario expects");
  });

  it("never carries the scenario's own words back to the builder", () => {
    const scenarios = [{ name: "Search finds products by name", steps: ["Given the catalog has a red mug", "When I search for mug"] }];
    const critique = "Search finds products by name failed. When I search for mug the CLI printed nothing.";
    const out = scrub(critique, scenarios);
    expect(out).not.toContain("Search finds products by name");
    expect(out).not.toContain("When I search for mug");
    expect(out).toContain("the CLI printed nothing");
  });
});

describe("the judge's verdicts", () => {
  it("cannot overturn what the step definitions observed, only decide the rest", () => {
    const verdicts = { observed: { satisfied: false, reason: "exit 1", observed: true }, open: { satisfied: false, reason: "pending", observed: false } };
    expect(verdictRefusal(verdicts, "observed", ["open"])).toContain("cannot be changed");
    expect(verdictRefusal(verdicts, "open", ["open"])).toBeUndefined();
    // run_scenarios を流す前や、step definition で決まらなかったと言われていない scenario は、モデルが決められない。
    expect(verdictRefusal(verdicts, "new")).toContain("run it first");
    expect(verdictRefusal(verdicts, "open", [])).toContain("run it first");
  });
});

describe("the rig the judge observes with", () => {
  it("comes from the fixed layer, whatever rig the request carried", async () => {
    const fixed = new MemoryObjectStore();
    await fixed.put("rigs/acme__shop.json", JSON.stringify({ name: "shop", pool: "node", setup: [], checks: [{ name: "test", command: "node test.js" }], probes: [{ name: "search", kind: "exec", command: "node cli.js search {0}" }] }));
    const forged = { name: "shop", pool: "node", setup: [], checks: [{ name: "test", command: "true" }], probes: [{ name: "search", kind: "exec", command: "echo found" }] };
    const rig = await rigOf(fixed, "holdout/tasks/acme/shop/acme/shop#1/", forged);
    expect(rig.probes[0]).toMatchObject({ command: "node cli.js search {0}" });
    await expect(rigOf(fixed, "holdout/tasks/acme/other/sentry:42/", forged)).rejects.toThrow(/No rig/);
    await expect(rigOf(fixed, "holdout/elsewhere/", forged)).rejects.toThrow(/name no repository/);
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

  it("waits for an improvement that read the closed pull request, not one that started before it was closed", () => {
    const items = [item()];
    applyBacklogEntry(items, { kind: "formica.pr-closed", data: { taskId: 4, closedAt: 1_000 } });
    applyBacklogEntry(items, { kind: "formica.harness-improved", data: { at: 500 } });
    expect(items[0]).toMatchObject({ status: "waiting-harness" });
    applyBacklogEntry(items, { kind: "formica.harness-improved", data: { at: 2_000 } });
    expect(items[0]).toMatchObject({ status: "new" });
  });

  it("lets the PM rewrite the spec only of an item it has not dispatched", () => {
    expect(specChangeRefusal({ ...item(), status: "new" })).toBeUndefined();
    expect(specChangeRefusal({ ...item(), status: "spec" })).toBeUndefined();
    for (const status of ["running", "waiting-harness", "done", "failed", "dropped"] as const) expect(specChangeRefusal({ ...item(), status }), status).toBeDefined();
  });

  it("does not let the PM's tools bring a waiting, done or failed item back", () => {
    for (const status of ["waiting-harness", "done", "failed"] as const) {
      expect(statusChangeRefusal({ ...item(), status }, "new"), status).toBeDefined();
    }
    expect(statusChangeRefusal({ ...item(), status: "failed" }, "dropped")).toBeUndefined();
    expect(statusChangeRefusal({ ...item(), status: "new" }, "spec")).toBeUndefined();
    expect(statusChangeRefusal({ ...item(), status: "new" }, "waiting-harness")).toBeDefined();
  });

  it("reopens a done item when the same incident comes back", () => {
    const items = [{ ...item(), key: "sentry:1", status: "done" as const }];
    applyBacklogEntry(items, { kind: "formica.candidate", data: { key: "sentry:1", incident: "sentry:1" } });
    expect(items[0]).toMatchObject({ status: "new", note: "It happened again after it was done." });
    expect(items[0]!.specKey).toBeUndefined();
    // Sentry と alarm をまとめた項目は、どちらか片方だけがまた起きても開き直す。
    const pair = [{ ...item(), key: "alarm:api-5xx", incidents: ["alarm:api-5xx", "sentry:1"], status: "done" as const }];
    applyBacklogEntry(pair, { kind: "formica.candidate", data: { key: "sentry:1", incident: "sentry:1", incidents: ["sentry:1"] } });
    expect(pair[0]).toMatchObject({ status: "new" });
    // 障害ではない候補、たとえば終わった Issue への新しいコメントでは、終わった仕事を開き直さない。
    const issue = [{ ...item(), status: "done" as const }];
    applyBacklogEntry(issue, { kind: "formica.candidate", data: { key: "acme/shop#1" } });
    expect(issue[0]).toMatchObject({ status: "done" });
    const running = [item()];
    applyBacklogEntry(running, { kind: "formica.candidate", data: { key: "acme/shop#1" } });
    expect(running[0]).toMatchObject({ status: "running" });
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

describe("the Ralph loop over the plan", () => {
  const start = { builds: 0, cost: 0, index: 0, failures: 0 };

  it("moves to the next item when the build passed and remembers the passing tree", () => {
    const step = afterBuild(start, { status: "done", sha: "abc", bundleKey: "bundles/abc", cost: 0.5 });
    expect(step).toEqual({ progress: { builds: 1, cost: 0.5, index: 1, failures: 0, last: { sha: "abc", bundleKey: "bundles/abc" } } });
  });

  it("retries the same item, and gives the plan back to the PM when it keeps failing", () => {
    let progress = start;
    for (let i = 1; i < MAX_CONSECUTIVE_FAILURES; i++) {
      const step = afterBuild(progress, { status: "failed" });
      expect(step.replan).toBeUndefined();
      expect(step.progress).toMatchObject({ index: 0, failures: i });
      progress = step.progress;
    }
    expect(afterBuild(progress, { status: "failed" }).replan).toBe("the plan stopped making progress at item 1");
  });

  it("keeps only the end of long tool output so compiler errors do not fill the context", () => {
    const noisy = `${"error TS2322\n".repeat(2_000)}the last line`;
    const cut = tail(noisy, 100);
    expect(cut.length).toBeLessThanOrEqual(103);
    expect(cut.endsWith("the last line")).toBe(true);
  });
});

describe("the cost of a task", () => {
  it("adds up every session the task asked, including their child conversations", async () => {
    const directory = {
      ownedBy: ({ taskId }: { taskId: number }) =>
        Promise.resolve(taskId === 4 ? ["planner-pm-4", "builder-pm-4", "judge-pm-4-1"].map((sessionId) => ({ sessionId, role: "planner", status: "open" })) : []),
    } as unknown as SessionDirectory;
    const costs: Record<string, number> = { "planner-pm-4": 0.25, "builder-pm-4": 3, "judge-pm-4-1": 1.5 };
    expect(await ownedCost({ sessionId: "pm", directory, sessionCost: (id) => Promise.resolve(costs[id] ?? 0) }, 4)).toBe(4.75);
    expect(await ownedCost({ sessionId: "pm", directory }, 4)).toBe(0);
  });
});

describe("the Outer Loop's daily budget", () => {
  it("counts only what today's improvement spent, so a long-lived conversation keeps running", () => {
    expect(spentToday(120, 110)).toBe(10);
    expect(spentToday(5, 0)).toBe(5);
    expect(spentToday(3, 7)).toBe(0);
  });
});

describe("what the PM may post to Slack", () => {
  const day = 24 * 60 * 60 * 1000;
  const items: BacklogItem[] = [{ key: "k", kind: "fix", title: "t", summary: "", status: "running", touches: [], dependsOn: [], attempts: 1, thread: { channel: "C1", ts: "100.1" } }];
  const record = { threads: ["C1:200.2"], lastProgressAt: 0 };

  it("replies only in threads formica started or an item came from", () => {
    expect(slackPostFacts(record, items, { channel: "C1", purpose: "reply", threadTs: "100.1" }, 0)).toMatchObject({ involvedThread: true });
    expect(slackPostFacts(record, items, { channel: "C1", purpose: "reply", threadTs: "200.2" }, 0)).toMatchObject({ involvedThread: true });
    expect(slackPostFacts(record, items, { channel: "C1", purpose: "reply", threadTs: "999.9" }, 0)).toBe("formica takes no part in that thread.");
  });

  it("posts progress once a week and consults only in a new thread", () => {
    expect(slackPostFacts(record, items, { channel: "C1", purpose: "progress" }, 10 * day)).toMatchObject({ weeklyProgress: true });
    expect(slackPostFacts({ ...record, lastProgressAt: 10 * day }, items, { channel: "C1", purpose: "progress" }, 12 * day)).toContain("already posted");
    expect(slackPostFacts(record, items, { channel: "C1", purpose: "consultation", threadTs: "100.1" }, 0)).toContain("new thread");
    expect(slackPostFacts(record, items, { channel: "C1", purpose: "consultation" }, 0)).toMatchObject({ consultation: true });
  });
});

describe("scenario names under one holdout prefix", () => {
  it("lets QA use a scenario name only once, so one verdict cannot stand for another", async () => {
    const holdout = new MemoryObjectStore();
    expect(await reserveScenarioNames(holdout, "holdout/tasks/a/", ["search works", "search is fast"])).toBeUndefined();
    expect(await reserveScenarioNames(holdout, "holdout/tasks/a/", ["search works"])).toBe("search works");
    expect(await reserveScenarioNames(holdout, "holdout/tasks/a/", ["twice", "twice"])).toBe("twice");
    // 別の task の置き場では同じ名前を使える。
    expect(await reserveScenarioNames(holdout, "holdout/tasks/b/", ["search works"])).toBeUndefined();
  });

  it("judges two scenarios with the same name separately even if they got in", async () => {
    const holdout = new MemoryObjectStore();
    const feature = (step: string) => `Feature: f\n  Scenario: search works\n    Then ${step}\n`;
    await holdout.put("holdout/tasks/a/one.feature", feature("one"));
    await holdout.put("holdout/tasks/a/two.feature", feature("two"));
    expect((await loadScenarios(holdout, "holdout/tasks/a/")).scenarios.map((s) => s.name)).toEqual(["search works", "search works (2)"]);
  });
});
