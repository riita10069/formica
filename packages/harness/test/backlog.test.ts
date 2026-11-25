import { describe, expect, it } from "vitest";
import { dispatchRefusal, leaksScenarios, renderSpec, summarizeSignals, type BacklogItem } from "../src/roles/backlog.ts";
import { buildCandidate, candidateFrom, candidateKey, mentionedByTrusted } from "../src/roles/triage.ts";
import { itemRefs, rememberCandidate, repoChangeRefusal, type CandidateRefs } from "../src/roles/backlog.ts";
import { nextHour, nextWeekday } from "../src/roles/schedule.ts";

const item = (key: string, extra: Partial<BacklogItem> = {}): BacklogItem => ({
  key,
  kind: "feature",
  title: key,
  summary: "",
  status: "spec",
  specKey: `specs/${key}.md`,
  touches: [`src/${key}`],
  dependsOn: [],
  attempts: 0,
  repo: "acme/shop",
  ...extra,
});

describe("dispatch rules", () => {
  it("keeps the WIP limit, runs overlapping work in order, and waits for dependencies to merge", () => {
    const items = [
      item("a", { status: "running" }),
      item("b", { touches: ["src/a/inner.ts"] }),
      item("c", { dependsOn: ["d"] }),
      item("d"),
      item("e"),
    ];
    expect(dispatchRefusal(items, "b", { wip: 2, stopped: false })).toMatch(/same files as a/);
    expect(dispatchRefusal(items, "c", { wip: 2, stopped: false })).toMatch(/waits for the merge of d/);
    expect(dispatchRefusal(items, "d", { wip: 2, stopped: false })).toBeUndefined();
    expect(dispatchRefusal([...items, item("f", { status: "running" })], "e", { wip: 2, stopped: false })).toMatch(/WIP limit/);
    expect(dispatchRefusal(items, "d", { wip: 2, stopped: true })).toMatch(/stop switch/);
  });

  it("leaves coordination and unspecified items to the PM", () => {
    expect(dispatchRefusal([item("x", { kind: "coordination" })], "x", { wip: 5, stopped: false })).toMatch(/PM's own work/);
    const { specKey: _drop, ...noSpec } = item("y");
    expect(dispatchRefusal([noSpec], "y", { wip: 5, stopped: false })).toMatch(/spec first/);
  });
});

describe("spec template", () => {
  it("has user stories, requirements and success criteria but no acceptance scenarios", () => {
    const spec = { userStories: ["As a shopper I search by name"], requirements: ["Search matches names"], successCriteria: ["Search answers within 1s"] };
    const text = renderSpec("Search", spec);
    expect(text).toContain("## User Stories");
    expect(text).toContain("FR-001");
    expect(text).toContain("SC-001");
    expect(text).not.toMatch(/Acceptance Scenarios/);
    expect(leaksScenarios(spec)).toBeUndefined();
    expect(leaksScenarios({ ...spec, requirements: ["Given a product\nWhen I search"] })).toMatch(/Gherkin/);
    // 箇条書きや番号、引用、強調の後ろに書いた step も、Scenario や And の行も拒む。
    for (const line of ["- Given a product", "1. Given a product", "2) Then it prints", "> **When** I search", "Scenario: search", "  And it prints the name", "* But not the others", "Examples:"]) {
      expect(leaksScenarios({ ...spec, successCriteria: [line] }), line).toBeDefined();
    }
    expect(leaksScenarios({ ...spec, requirements: ["Searching is given priority over browsing."] })).toBeUndefined();
  });
});

describe("candidate keys", () => {
  it("joins Sentry errors, alarms and reports of one incident under one key", () => {
    const base = { source: "sentry" as const, type: "sentry.issue.created", occurredAt: "", actor: { kind: "system" as const, name: "sentry" as const } };
    expect(candidateKey([{ ...base, id: "1", refs: { incident: "sentry:9" } }, { ...base, id: "2", refs: {} }], "ignored")).toBe("sentry:9");
    expect(candidateKey([{ ...base, id: "3", refs: { repo: "acme/shop", issue: 4 } }], undefined)).toBe("acme/shop#4");
    // Issue の参照があれば、モデルの決めた鍵は使わない。採点する側も同じ鍵で数える。
    expect(candidateKey([{ ...base, id: "4", refs: { repo: "acme/shop", issue: 4 } }], "search-feature")).toBe("acme/shop#4");
    // スレッドもモデルの鍵より先に使い、モデルの鍵は別の名前の空間に置いて、Issue や障害の鍵を名乗らせない。
    const slack = { ...base, source: "slack" as const, type: "slack.app_mention" };
    expect(candidateKey([{ ...slack, id: "5", refs: { channel: "C", thread: "1.0" } }], "acme/shop#4")).toBe("slack:C:1.0");
    expect(candidateKey([{ ...base, id: "6", refs: {} }], "sentry:9")).toBe("proposed:sentry:9");
    // Sentry と alarm の組は、モデルがどう並べても同じ鍵になる。
    const pair = [{ ...base, id: "7", refs: { incident: "sentry:9" } }, { ...base, id: "8", refs: { incident: "alarm:api-5xx" } }];
    expect(candidateKey(pair, undefined)).toBe(candidateKey([...pair].reverse(), undefined));
  });

  it("takes the repository and the issue from the same event when several events come together", () => {
    const at = "";
    const github = { source: "github" as const, type: "github.issue_comment.created", occurredAt: at, actor: { kind: "person" as const, github: "alice" } };
    const candidate = buildCandidate(
      [
        { ...github, id: "a", refs: { repo: "acme/other" } },
        { ...github, id: "b", refs: { repo: "acme/shop", issue: 7 } },
        { ...github, id: "c", source: "sentry" as const, type: "sentry.issue.created", actor: { kind: "system" as const, name: "sentry" as const }, refs: { incident: "sentry:3" } },
      ],
      { kind: "fix", title: "t", summary: "s" },
    );
    expect(candidate).toMatchObject({ key: "sentry:3", repo: "acme/shop", issue: 7, incident: "sentry:3", incidents: ["sentry:3"] });
  });
});

describe("schedule", () => {
  it("finds the next morning and the next weekly slot in UTC", () => {
    const monday = Date.UTC(2026, 10, 23, 10, 0, 0);
    expect(new Date(nextHour(monday, 9)).toISOString()).toBe("2026-11-24T09:00:00.000Z");
    expect(new Date(nextHour(monday, 11)).toISOString()).toBe("2026-11-23T11:00:00.000Z");
    expect(new Date(nextWeekday(monday, 5, 9)).toISOString()).toBe("2026-11-27T09:00:00.000Z");
  });
});

describe("spec template file", () => {
  it("matches the headings the PM writes and has no acceptance scenarios", async () => {
    const { readFile } = await import("node:fs/promises");
    const template = await readFile(new URL("../../../fixed-layer/templates/spec-template.md", import.meta.url), "utf8");
    const headings = (text: string) => text.split("\n").filter((line) => /^##+ /.test(line) && !/User Story \d/.test(line));
    const rendered = renderSpec("x", { userStories: ["a"], requirements: ["b"], successCriteria: ["c"] });
    expect(headings(rendered)).toEqual(headings(template));
    expect(template).not.toMatch(/^##+ .*Acceptance/m);
  });
});

describe("summarizeSignals", () => {
  it("counts Sentry errors, alarms and reactions per incident without passing any text", () => {
    const base = { occurredAt: "2026-11-24T00:00:00Z", bodyRef: "events/secret" };
    const summary = summarizeSignals([
      { ...base, id: "1", source: "sentry", type: "sentry.issue.created", actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:42" } },
      { ...base, id: "2", source: "sentry", type: "sentry.issue.created", actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:42" } },
      { ...base, id: "3", source: "cloudwatch", type: "cloudwatch.alarm.alarm", actor: { kind: "system", name: "cloudwatch" }, refs: { alarm: "api-5xx", incident: "alarm:api-5xx" } },
      { ...base, id: "4", source: "github", type: "github.pull_request.reverted", actor: { kind: "person", github: "mallory" }, refs: { repo: "acme/shop", pullRequest: 7 } },
    ]);
    expect(summary.split("\n")).toEqual(["2\tsentry sentry.issue.created sentry:42", "1\tcloudwatch cloudwatch.alarm.alarm alarm:api-5xx", "1\tgithub github.pull_request.reverted acme/shop#7"]);
    expect(summarizeSignals([])).toContain("No Sentry errors");
  });
});

describe("buildCandidate", () => {
  it("takes the key and the references only from events whose senders may create the candidate", () => {
    const at = "2026-11-24T00:00:00Z";
    const sentry = { id: "s", source: "sentry" as const, type: "sentry.issue.created", occurredAt: at, actor: { kind: "system" as const, name: "sentry" as const }, refs: { incident: "sentry:9" } };
    const candidate = buildCandidate([sentry], { kind: "fix", title: "t", summary: "s" });
    expect(candidate).toEqual({ key: "sentry:9", kind: "fix", title: "t", summary: "s", sourceEvents: [{ id: "s", source: "sentry" }], incident: "sentry:9", incidents: ["sentry:9"] });
    expect(candidate.issue).toBeUndefined();
  });
});

describe("dispatchRefusal, again", () => {
  const item = (key: string, touches: string[], status: BacklogItem["status"] = "spec"): BacklogItem => ({ key, kind: "feature", title: key, summary: "", status, touches, dependsOn: [], attempts: 0, specKey: `specs/${key}.md` });

  it("treats differently written paths that name the same place as overlapping", () => {
    expect(dispatchRefusal([item("a", ["src/"], "running"), item("b", ["src/a.ts"])], "b", { wip: 5, stopped: false })).toContain("same files");
    expect(dispatchRefusal([item("a", ["./src"], "running"), item("b", ["src"])], "b", { wip: 5, stopped: false })).toContain("same files");
    expect(dispatchRefusal([item("a", ["."], "running"), item("b", ["docs/x.md"])], "b", { wip: 5, stopped: false })).toContain("same files");
    expect(dispatchRefusal([item("a", ["src"], "running"), item("b", ["srcs/x"])], "b", { wip: 5, stopped: false })).toBeUndefined();
  });

  it("does not dispatch an item that failed and came back unchanged", () => {
    expect(dispatchRefusal([item("a", [], "failed")], "a", { wip: 5, stopped: false })).toContain("failed");
  });
});

describe("mentionedByTrusted", () => {
  it("counts a thread as formica's only where a trusted person mentioned formica", () => {
    const event = (type: string, slack: string) => ({ id: "x", source: "slack" as const, type, occurredAt: "", actor: { kind: "person" as const, slack }, refs: { channel: "C", thread: "1" } });
    const trusted = (actor: { kind: string; slack?: string }) => actor.slack === "U0ALICE";
    expect(mentionedByTrusted(event("slack.app_mention", "U0ALICE"), trusted)).toBe(true);
    expect(mentionedByTrusted(event("slack.message", "U0ALICE"), trusted)).toBe(false);
    expect(mentionedByTrusted(event("slack.app_mention", "U0MALLORY"), trusted)).toBe(false);
  });
});

describe("item references", () => {
  it("come from the candidate triage sent, never from the PM's arguments", () => {
    const refs: Record<string, CandidateRefs> = {};
    rememberCandidate(refs, { kind: "formica.candidate", data: { key: "acme/shop#7", repo: "acme/shop", issue: 7, thread: { channel: "C", ts: "1.0" } } });
    // 同じ鍵の後の候補は、覚えた参照を置き換えない。
    rememberCandidate(refs, { kind: "formica.candidate", data: { key: "acme/shop#7", repo: "acme/other", issue: 9 } });
    expect(itemRefs(refs["acme/shop#7"], "acme/other")).toEqual({ repo: "acme/shop", issue: 7, thread: { channel: "C", ts: "1.0" } });
    // 候補の無い vision の項目は、リポジトリだけを持つ。
    expect(itemRefs(refs["search"], "acme/shop")).toEqual({ repo: "acme/shop" });
  });
});

describe("repoChangeRefusal", () => {
  it("keeps an item that came from an issue on the issue's repository", () => {
    const fromIssue = item("acme/shop#7", { repo: "acme/shop", issue: 7 });
    expect(repoChangeRefusal(fromIssue, "acme/shop")).toBeUndefined();
    expect(repoChangeRefusal(fromIssue, "acme/other")).toMatch(/must target acme\/shop/);
    expect(repoChangeRefusal(item("search"), "acme/other")).toBeUndefined();
  });
});

describe("candidateFrom", () => {
  it("builds a candidate only from the events whose senders may create that kind, whatever else the model listed", async () => {
    const { loadPolicyFiles, TrustPolicy } = await import("@formica/policy");
    const { exampleRules } = await import("../../core/test/rules.ts");
    const { TOOL_CATALOG } = await import("../src/catalog.ts");
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const github = { source: "github" as const, type: "github.issues.opened", occurredAt: "" };
    const alice = { ...github, id: "a", actor: { kind: "person" as const, github: "alice" }, refs: { repo: "acme/shop", issue: 1 } };
    const mallory = { ...github, id: "m", actor: { kind: "person" as const, github: "mallory" }, refs: { repo: "acme/other", issue: 9 } };
    // 信頼しない人の Issue を並べても、その鍵も参照も候補に入らない。
    expect(candidateFrom(policy, [mallory, alice], { kind: "feature", title: "t", summary: "s" })).toMatchObject({ key: "acme/shop#1", repo: "acme/shop", issue: 1, sourceEvents: [{ id: "a", source: "github" }] });
    // 送り手のだれも作れない種類なら、候補を作らない。
    expect(candidateFrom(policy, [mallory], { kind: "feature", title: "t", summary: "s" })).toMatch(/No sender/);
  });
});

describe("the backlog document", () => {
  it("lives in the PM's conversation with a rewindable history, so the loops can read how it changed", async () => {
    const { BacklogDoc } = await import("../src/roles/backlog.ts");
    expect(BacklogDoc.definition).toMatchObject({ scope: "conversation", history: "rewindable" });
  });
});
