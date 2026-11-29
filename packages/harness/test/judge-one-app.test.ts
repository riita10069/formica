import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { GitHubClient } from "@formica/connectors";
import { MockGitHub } from "@formica/mocks";
import { describe, expect, it } from "vitest";
import { APPROVED_MARK, CHANGES_MARK, countsAsReview, JUDGE_STATUS, judgeRounds, reviewVerdict, submittedReview } from "../src/roles/judge.ts";

const run = promisify(execFile);
const port = (server: Server) => (server.address() as { port: number }).port;
const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++) await new Promise((r) => setTimeout(r, 10));
};

describe("the judge when every role is one GitHub App", () => {
  it("turns an approve or a change request on its own login's pull request into a marked comment, and leaves other logins' reviews alone", () => {
    const approve = { event: "APPROVE" as const, body: "Reviewed abc." };
    const changes = { event: "REQUEST_CHANGES" as const, body: `${CHANGES_MARK}\nFix it.` };
    expect(submittedReview(approve, true)).toEqual({ event: "COMMENT", body: `${APPROVED_MARK}\nReviewed abc.` });
    expect(submittedReview(changes, true)).toEqual({ event: "COMMENT", body: changes.body });
    expect(submittedReview(approve, false)).toEqual(approve);
    expect(submittedReview(changes, false)).toEqual(changes);
    expect(submittedReview({ event: "COMMENT", body: "x" }, true)).toEqual({ event: "COMMENT", body: "x" });
  });

  it("reads the verdict from the state, or from the mark of an unedited comment, and counts the marked comment as a finished review", () => {
    expect(reviewVerdict({ state: "APPROVED" })).toBe("approved");
    expect(reviewVerdict({ state: "CHANGES_REQUESTED" })).toBe("changes");
    expect(reviewVerdict({ state: "COMMENTED", body: `${APPROVED_MARK}\nok` })).toBe("approved");
    expect(reviewVerdict({ state: "COMMENTED", body: `${CHANGES_MARK}\nno` })).toBe("changes");
    // 書き換えられた印は判定に数えない。書き込める人なら誰でもレビューの本文を書き換えられる。
    expect(reviewVerdict({ state: "COMMENTED", body: `${APPROVED_MARK}\nok`, edited: true })).toBeUndefined();
    expect(reviewVerdict({ state: "COMMENTED", body: "a note" })).toBeUndefined();
    expect(countsAsReview({ state: "COMMENTED", body: `${APPROVED_MARK}\nok` })).toBe(true);
    expect(countsAsReview({ state: "COMMENTED", body: "a note" })).toBe(false);
  });

  it("is refused an approve on its own pull request like real GitHub, and merges on the judge's status with the marked comment", async () => {
    const bot = "formica-bot[bot]";
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: bot, ciDelayMs: 5, requiredStatuses: { "acme/shop": [JUDGE_STATUS] } });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const url = `http://127.0.0.1:${port(server)}`;
    const app = new GitHubClient({ baseUrl: url, token: () => Promise.resolve("ghs_app") });
    const judge = { login: bot, github: app, git: { baseUrl: url, token: () => Promise.resolve("ghs_app") } };
    const logins = { pm: bot, builder: bot, judge: bot };
    try {
      const issue = await github.openIssue("acme/shop", { title: "Search", body: "Find products.", user: "alice" });
      const branch = `formica/issue-${issue}`;
      const work = mkdtempSync(join(tmpdir(), "clone-"));
      await run("git", ["clone", "-q", `http://x-access-token:ghs_app@127.0.0.1:${port(server)}/acme/shop.git`, work]);
      const g = (...args: string[]) => run("git", ["-c", "user.name=b", "-c", "user.email=b@b", ...args], { cwd: work });
      await g("checkout", "-qb", branch);
      writeFileSync(join(work, "search.txt"), "search\n");
      await g("add", "-A");
      await g("commit", "-qm", "search");
      await g("push", "-q", "origin", branch);
      const pr = await app.createPullRequest("acme/shop", { title: "Search", head: branch, base: "main", body: `Closes #${issue}` });
      await expect(app.createReview("acme/shop", pr.number, { event: "APPROVE", body: "ok", commitId: pr.head.sha })).rejects.toThrow(/own pull request/);
      await expect(app.createReview("acme/shop", pr.number, { event: "REQUEST_CHANGES", body: "no", commitId: pr.head.sha })).rejects.toThrow(/own pull request/);
      // 変更を求める講評は、印を付けたコメントでも講評の回数に数える。
      await app.createReview("acme/shop", pr.number, { ...submittedReview({ event: "REQUEST_CHANGES", body: `${CHANGES_MARK}\nno` }, true), commitId: pr.head.sha });
      expect(await judgeRounds(judge, logins, "acme/shop", issue, branch)).toBe(1);
      await app.createStatus("acme/shop", pr.head.sha, { state: "failure", context: JUDGE_STATUS, description: "changes" });
      await app.enableAutoMerge(pr.node_id!);
      await until(() => github.issues("acme/shop").find((i) => i.number === pr.number)?.pull_request?.ciPassed === pr.head.sha);
      expect(github.issues("acme/shop").find((i) => i.number === pr.number)?.pull_request?.merged).toBe(false);
      // approve の代わりの印のコメントと success の status で、ruleset は approve を待たずに merge する。
      await app.createReview("acme/shop", pr.number, { ...submittedReview({ event: "APPROVE", body: "Reviewed." }, true), commitId: pr.head.sha });
      await app.createStatus("acme/shop", pr.head.sha, { state: "success", context: JUDGE_STATUS, description: "ok" });
      await until(() => github.issues("acme/shop").find((i) => i.number === pr.number)?.pull_request?.merged === true);
      expect(github.issues("acme/shop").find((i) => i.number === pr.number)?.pull_request?.merged).toBe(true);
      const verdicts = (await app.listReviews("acme/shop", pr.number)).map(reviewVerdict);
      expect(verdicts).toEqual(["changes", "approved"]);
    } finally {
      await github.close();
    }
  });
});
