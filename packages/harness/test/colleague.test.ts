import { describe, expect, it } from "vitest";
import { noticeText } from "../src/notices.ts";
import { dependenciesOf } from "../src/roles/builder.ts";
import { issueOfBranch } from "../src/roles/judge.ts";
import { deskSession, parsePlan, renderPlan } from "../src/roles/planner.ts";

describe("the signals the roles leave each other on GitHub", () => {
  it("carry a plan the builder can read back, and nothing more", () => {
    const items = [{ title: "Add a search command", detail: "print matching names" }];
    expect(parsePlan(renderPlan(3, items))).toEqual(items);
    expect(parsePlan("Plan: just do it")).toBeUndefined();
    expect(parsePlan("```json\n{\"title\": 1}\n```")).toBeUndefined();
  });

  it("name the issue a pull request closes by its branch, and the issues a spec depends on by its lines", () => {
    expect(issueOfBranch("formica/issue-12")).toBe(12);
    expect(issueOfBranch("feature/issue-12")).toBeUndefined();
    expect(issueOfBranch("formica/issue-12-and-more")).toBeUndefined();
    expect(dependenciesOf("# Spec\nDepends on #4\n- Depends on #7\nThis also depends on #9 somehow")).toEqual([4, 7]);
  });

  it("put each piece of work at a desk named after its role, repository, issue and task", () => {
    expect(deskSession("builder", "acme/shop", 5, 12)).toBe("builder-acme-shop-5-12");
  });

  it("tell a role what happened and where, without any text someone wrote", () => {
    const text = noticeText({ id: "github:x", source: "github", type: "github.issues.labeled", occurredAt: "", actor: { kind: "system", name: "github", login: "formica-pm[bot]" }, refs: { repo: "acme/shop", issue: 3 }, labels: [{ name: "formica:ready", by: { kind: "system", name: "github", login: "formica-pm[bot]" } }] });
    expect(text).toContain("github.issues.labeled on issue #3 in acme/shop by formica-pm[bot] (label formica:ready).");
  });
});
