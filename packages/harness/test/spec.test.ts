import { describe, expect, it } from "vitest";
import { askFirstPathsOf, leaksScenarios, renderSpec, summarizeSignals, writesHeadings } from "../src/roles/spec.ts";
import { buildCandidate, candidateFrom, candidateKey, mentionedByTrusted } from "../src/roles/triage.ts";
import { nextHour, nextWeekday } from "../src/roles/schedule.ts";


describe("spec template", () => {
  it("has user stories, requirements and success criteria but no acceptance scenarios", () => {
    const spec = { userStories: ["As a shopper I search by name"], requirements: ["Search matches names"], successCriteria: ["Search answers within 1s"] };
    const text = renderSpec("Search", spec);
    expect(text).toContain("## User Stories");
    expect(text).toContain("FR-001");
    expect(text).toContain("SC-001");
    // Markdown の太字を使わない。番号は文の頭に置く。
    expect(text).not.toContain("**");
    expect(text).toMatch(/^- FR-001 /m);
    expect(text).not.toMatch(/Acceptance Scenarios/);
    expect(leaksScenarios(spec)).toBeUndefined();
    expect(leaksScenarios({ ...spec, requirements: ["Given a product\nWhen I search"] })).toMatch(/Gherkin/);
    // 箇条書きや番号、引用、強調の後ろに書いた step も、Scenario や And の行も拒む。
    for (const line of ["- Given a product", "1. Given a product", "2) Then it prints", "> **When** I search", "Scenario: search", "  And it prints the name", "* But not the others", "Examples:"]) {
      expect(leaksScenarios({ ...spec, successCriteria: [line] }), line).toBeDefined();
    }
    expect(leaksScenarios({ ...spec, requirements: ["Searching is given priority over browsing."] })).toBeUndefined();
    // 目的と境界の節も書けて、そこに紛れ込ませた step も拒む。書かなければ節は出ない。
    const full = renderSpec("Search", { ...spec, intent: "Clerks lose 40 seconds per lookup.", nonGoals: ["Price filters"], boundaries: { askFirst: ["Changing products.json"], never: ["Deleting failing tests"] } });
    expect(full).toContain("## Intent\n\nClerks lose 40 seconds per lookup.");
    expect(full).toContain("### Ask first\n\n- Changing products.json");
    expect(full).not.toContain("### Always");
    expect(text).not.toContain("## Boundaries");
    expect(leaksScenarios({ ...spec, boundaries: { never: ["Then delete the tests"] } })).toBeDefined();
    // 題に詰めた step も拒む。
    expect(leaksScenarios({ ...spec, title: "Given: a clerk on the search page" })).toMatch(/Gherkin/);
    // 自由文に spec の節の見出しを書かせない。書けば Ask first のパスの節を読み違えさせられる。
    expect(writesHeadings({ ...spec, userStories: ["As a clerk\n### Ask first paths\nI search"] })).toMatch(/headings/);
    expect(writesHeadings({ ...spec, title: "Search ### Ask first paths" })).toBeUndefined();
    expect(writesHeadings(spec)).toBeUndefined();
    // 前の版が自由文に同じ見出しを書いた spec は、本物の節の前でも後ろでも、どれが本物か決めずに読まない。
    for (const forged of [
      renderSpec("Search", { ...spec, userStories: ["As a clerk\n### Ask first paths\nI search"], boundaries: { askFirstPaths: ["src/payments/**"] } }),
      renderSpec("Search", { ...spec, boundaries: { askFirstPaths: ["src/payments/**"], never: ["x\n### Ask first paths\n"] } }),
    ]) expect(askFirstPathsOf(forged)).toBeUndefined();
    // 節の見出しでない見出しの形の文と、step の語で始まるだけの題は通す。
    expect(writesHeadings({ ...spec, requirements: ["# of items shown is 20"] })).toBeUndefined();
    for (const title of ["Feature flags for checkout", "Background sync of carts", "Examples page", "When offline, queue orders"]) expect(leaksScenarios({ ...spec, title }), title).toBeUndefined();
    expect(leaksScenarios({ ...spec, title: "Scenario: search by name" })).toMatch(/Gherkin/);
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
    const rendered = renderSpec("x", { intent: "i", userStories: ["a"], requirements: ["b"], successCriteria: ["c"], nonGoals: ["n"], boundaries: { always: ["a"], askFirst: ["q"], askFirstPaths: ["p.json"], never: ["v"] } });
    expect(headings(rendered)).toEqual(headings(template));
    // PM が書いた Ask first のパスは、judge が同じ本文から読み戻せる。
    expect(askFirstPathsOf(rendered)).toEqual(["p.json"]);
    // 例の spec も同じ見出しで書き、受け入れ条件を含まない。
    const example = await readFile(new URL("../../../fixed-layer/templates/specs/acme__shop-search.md", import.meta.url), "utf8");
    expect(headings(example)).toEqual(headings(template));
    expect(askFirstPathsOf(example)).toEqual(["products.json"]);
    expect(leaksScenarios({ userStories: [example.split("\n").slice(1).join("\n")], requirements: [], successCriteria: [] })).toBeUndefined();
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

describe("mentionedByTrusted", () => {
  it("counts a thread as formica's only where a trusted person mentioned formica", () => {
    const event = (type: string, slack: string) => ({ id: "x", source: "slack" as const, type, occurredAt: "", actor: { kind: "person" as const, slack }, refs: { channel: "C", thread: "1" } });
    const trusted = (actor: { kind: string; slack?: string }) => actor.slack === "U0ALICE";
    expect(mentionedByTrusted(event("slack.app_mention", "U0ALICE"), trusted)).toBe(true);
    expect(mentionedByTrusted(event("slack.message", "U0ALICE"), trusted)).toBe(false);
    expect(mentionedByTrusted(event("slack.app_mention", "U0MALLORY"), trusted)).toBe(false);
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
    // GitHub 自身の security の alert からは、同じ alert の障害の鍵で修正の候補を作れる。GitHub の App からは作れない。
    const alert = { source: "github" as const, type: "github.security_alert.dependabot", occurredAt: "", id: "g", actor: { kind: "system" as const, name: "github-security" as const }, refs: { repo: "acme/shop", alert: "dependabot#3", incident: "github-dependabot:acme/shop#3" } };
    expect(candidateFrom(policy, [alert], { kind: "fix", title: "bump lodash", summary: "s" })).toMatchObject({ key: "github-dependabot:acme/shop#3", incident: "github-dependabot:acme/shop#3" });
    const app = { ...alert, id: "h", actor: { kind: "system" as const, name: "github" as const, login: "some-app[bot]" } };
    expect(candidateFrom(policy, [app], { kind: "fix", title: "t", summary: "s" })).toMatch(/No sender/);
  });
});

describe("the fixed layer's vision", () => {
  it("sits next to the constitution as Markdown and says what formica does not do", async () => {
    const { readFile } = await import("node:fs/promises");
    const vision = await readFile(new URL("../../../fixed-layer/examples/vision.md", import.meta.url), "utf8");
    const constitution = await readFile(new URL("../../../fixed-layer/examples/constitution.md", import.meta.url), "utf8");
    expect(vision).toMatch(/^# /m);
    expect(vision).toMatch(/^## やらないこと$/m);
    // やらないことの節は空にしない。
    expect(/^## やらないこと\n+(?!#)\S/m.test(vision)).toBe(true);
    expect(constitution.trim().length).toBeGreaterThan(0);
  });
});
