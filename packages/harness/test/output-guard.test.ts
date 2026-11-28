import { GitHubClient } from "@formica/connectors";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { GITHUB_WRITES, guardGitHub, UNGUARDED_GITHUB_WRITES } from "../src/roles/common.ts";

describe("役割の GitHub の書き込み", () => {
  it("は、送る前にどれも信頼ポリシーの出力の決まりで確かめ、断られたものは GitHub に届かない", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const sent: string[] = [];
    const fake = {
      login: "x",
      createReview: (repo: string) => (sent.push(`review ${repo}`), Promise.resolve({})),
      createIssueComment: (repo: string) => (sent.push(`comment ${repo}`), Promise.resolve({ id: 1 })),
      addLabels: (repo: string) => (sent.push(`label ${repo}`), Promise.resolve({})),
      getIssue: (repo: string) => (sent.push(`read ${repo}`), Promise.resolve({})),
    };
    const repo = exampleRules.allowlist.repos[0]!;
    // judge はレビューしか書けず、コメントも書けない。
    const judge = guardGitHub(fake, "judge", () => policy);
    await judge.createReview(repo);
    await expect(judge.createIssueComment(repo)).rejects.toThrow(/does not let judge use github_comment/);
    // allowlist の外のリポジトリには、どの役割も書けない。読むのは確かめない。
    const triage = guardGitHub(fake, "triage", () => policy);
    await triage.addLabels(repo);
    await expect(triage.addLabels("evil/repo")).rejects.toThrow(/does not let triage use github_label in evil\/repo/);
    await expect(triage.createReview(repo)).rejects.toThrow(/github_review/);
    await triage.getIssue("evil/repo");
    expect(sent).toEqual([`review ${repo}`, `label ${repo}`, "read evil/repo"]);
    expect(judge.login).toBe("x");
  });

  it("は、GitHub の client の書き込みの関数をすべて確かめる", () => {
    // 送る method を本文に書いた関数を書き込みとみなす。GraphQL で読むだけの関数は名前で外す。
    const reads = new Set(["listReviews", "contentEdits"]);
    const methods = Object.getOwnPropertyNames(GitHubClient.prototype).filter((name) => {
      const value = (GitHubClient.prototype as unknown as Record<string, unknown>)[name];
      return name !== "constructor" && typeof value === "function" && /"(POST|PATCH|PUT|DELETE)"/.test(String(value)) && !reads.has(name);
    });
    expect(methods.length).toBeGreaterThan(5);
    for (const name of methods) expect(GITHUB_WRITES[name] !== undefined || UNGUARDED_GITHUB_WRITES.has(name), name).toBe(true);
  });
});
