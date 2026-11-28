import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { GitHubClient } from "@formica/connectors";
import { MockGitHub } from "@formica/mocks";
import { describe, expect, it } from "vitest";
import { CHANGES_MARK, judgeRounds } from "../src/roles/judge.ts";
import { WAITING_MARK } from "../src/roles/pm.ts";

const run = promisify(execFile);
const port = (server: Server) => (server.address() as { port: number }).port;

describe("the judge's limit on review rounds", () => {
  it("counts every pull request the builder opened for the issue, so closing and opening again does not reset it, and starts over after a harness improvement", async () => {
    const logins = { pm: "formica-pm[bot]", builder: "formica-builder[bot]", judge: "formica-judge[bot]" };
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", ciDelayMs: 5, apps: { ghs_pm: logins.pm, ghs_builder: logins.builder, ghs_judge: logins.judge } });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const url = `http://127.0.0.1:${port(server)}`;
    const as = (token: string) => new GitHubClient({ baseUrl: url, token: () => Promise.resolve(token) });
    const judge = { login: logins.judge, github: as("ghs_judge"), git: { baseUrl: url, token: () => Promise.resolve("ghs_judge") } };
    try {
      const issue = await github.openIssue("acme/shop", { title: "Search", body: "Find products.", user: "alice" });
      const branch = `formica/issue-${issue}`;
      const work = mkdtempSync(join(tmpdir(), "clone-"));
      await run("git", ["clone", "-q", `http://x-access-token:ghs_builder@127.0.0.1:${port(server)}/acme/shop.git`, work]);
      const g = (...args: string[]) => run("git", ["-c", "user.name=b", "-c", "user.email=b@b", ...args], { cwd: work });
      await g("checkout", "-qb", branch);
      writeFileSync(join(work, "search.txt"), "search\n");
      await g("add", "-A");
      await g("commit", "-qm", "search");
      await g("push", "-q", "origin", branch);
      const changes = async (number: number, sha: string) => as("ghs_judge").createReview("acme/shop", number, { event: "REQUEST_CHANGES", body: "no", commitId: sha });
      const first = await as("ghs_builder").createPullRequest("acme/shop", { title: "Search", head: branch, base: "main", body: `Closes #${issue}` });
      await changes(first.number, first.head.sha);
      // builder が PR を閉じて同じ branch で出し直しても、前の PR の講評も数える。
      await github.closeWithReview("acme/shop", first.number, "", logins.builder);
      const second = await as("ghs_builder").createPullRequest("acme/shop", { title: "Search", head: branch, base: "main", body: `Closes #${issue}` });
      await changes(second.number, second.head.sha);
      expect(await judgeRounds(judge, logins, "acme/shop", issue, branch)).toBe(2);
      // builder がレビューを取り下げても、judge の印の付いた講評は数える。印の無い取り下げは数えない。
      const marked = await as("ghs_judge").createReview("acme/shop", second.number, { event: "REQUEST_CHANGES", body: `${CHANGES_MARK}\nno`, commitId: second.head.sha });
      github.dismissReview("acme/shop", second.number, marked.id);
      expect(await judgeRounds(judge, logins, "acme/shop", issue, branch)).toBe(3);
      // 人が PR を閉じ、PM が改善を待たせたあとは、新しい試みとして数え直す。
      await as("ghs_pm").createIssueComment("acme/shop", issue, `${WAITING_MARK}\n#${second.number} was closed without merging.`);
      expect(await judgeRounds(judge, logins, "acme/shop", issue, branch)).toBe(0);
    } finally {
      await github.close();
    }
  });
});
