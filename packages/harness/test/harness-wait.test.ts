import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { GitHubClient } from "@formica/connectors";
import type { FormicaEvent } from "@formica/core";
import { MockGitHub } from "@formica/mocks";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { LABELS } from "../src/extensions/github.ts";
import { announceImprovement } from "../src/roles/outer.ts";
import { attemptOf, harnessWaitTools } from "../src/roles/pm.ts";
import type { RoleDeps } from "../src/roles/common.ts";

const run = promisify(execFile);
const port = (server: Server) => (server.address() as { port: number }).port;

describe("an issue whose pull request a person reverted", () => {
  it("is reopened, waits for a harness improvement, is unblocked by it, and starts a fresh attempt", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const logins = { pm: "formica-pm[bot]", builder: "formica-builder[bot]", outer: "formica-outer[bot]" };
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", ciDelayMs: 5, apps: { ghs_pm: logins.pm, ghs_builder: logins.builder, ghs_outer: logins.outer } });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const url = `http://127.0.0.1:${port(server)}`;
    const as = (token: string) => new GitHubClient({ baseUrl: url, token: () => Promise.resolve(token) });
    const identity = (token: string, login: string) => ({ login, github: as(token), git: { baseUrl: url, token: () => Promise.resolve(token) } });
    try {
      const issue = await github.openIssue("acme/shop", { title: "Search", body: "Find products.", user: "alice" });
      const work = mkdtempSync(join(tmpdir(), "clone-"));
      await run("git", ["clone", "-q", `http://x-access-token:ghs_builder@127.0.0.1:${port(server)}/acme/shop.git`, work]);
      const g = (...args: string[]) => run("git", ["-c", "user.name=b", "-c", "user.email=b@b", ...args], { cwd: work });
      await g("checkout", "-qb", `formica/issue-${issue}`);
      writeFileSync(join(work, "search.txt"), "search\n");
      await g("add", "-A");
      await g("commit", "-qm", "search");
      await g("push", "-q", "origin", `formica/issue-${issue}`);
      const pr = await as("ghs_builder").createPullRequest("acme/shop", { title: "Search", head: `formica/issue-${issue}`, base: "main", body: `Closes #${issue}` });
      for (let i = 0; i < 100 && github.issues("acme/shop").find((x) => x.number === pr.number)?.pull_request?.ciPassed !== pr.head.sha; i++) await new Promise((r) => setTimeout(r, 10));
      await as("ghs_builder").mergePullRequest("acme/shop", pr.number, pr.head.sha);
      for (let i = 0; i < 100 && (await as("ghs_pm").getIssue("acme/shop", issue)).state !== "closed"; i++) await new Promise((r) => setTimeout(r, 10));

      // alice が PR を revert した。PM はその知らせから、閉じた Issue を開き直して改善を待たせる。
      const reverted: FormicaEvent = { id: "github:revert", source: "github", type: "github.pull_request.reverted", occurredAt: "", actor: { kind: "person", github: "alice" }, refs: { repo: "acme/shop", pullRequest: pr.number } };
      const deps = { policy: () => policy, rules: () => exampleRules, colleagues: logins, events: { get: (id: string) => Promise.resolve(id === reverted.id ? reverted : undefined) } } as unknown as RoleDeps;
      const { waitForHarness, resume } = harnessWaitTools(deps, identity("ghs_pm", logins.pm), () => undefined);
      const call = async (tool: typeof waitForHarness | typeof resume, args: Record<string, unknown>) => {
        const result = await (tool.execute)(args as never, undefined as never, context);
        return { text: (result.output as { text: string }[]).map((o) => o.text).join(""), isError: result.isError === true };
      };
      expect((await call(waitForHarness, { repo: "acme/shop", pullRequest: pr.number, eventId: reverted.id })).isError).toBe(false);
      const waiting = await as("ghs_pm").getIssue("acme/shop", issue);
      expect(waiting.state).toBe("open");
      expect(waiting.labels.map((l) => l.name)).toContain(LABELS.blocked);
      // 人が PR を merge せずに閉じ、Issue も自分で閉じたときは、開き直さず、待たせもしない。
      const dropped = await github.openIssue("acme/shop", { title: "Wishlist", body: "Keep a wishlist.", user: "alice" });
      await g("checkout", "-qb", `formica/issue-${dropped}`, "main");
      writeFileSync(join(work, "wishlist.txt"), "wishlist\n");
      await g("add", "-A");
      await g("commit", "-qm", "wishlist");
      await g("push", "-q", "origin", `formica/issue-${dropped}`);
      const unwanted = await as("ghs_builder").createPullRequest("acme/shop", { title: "Wishlist", head: `formica/issue-${dropped}`, base: "main", body: `Closes #${dropped}` });
      await github.closeWithReview("acme/shop", unwanted.number, "We do not want this.", "alice");
      await github.closeIssue("acme/shop", dropped, "alice");
      const closed: FormicaEvent = { id: "github:closed", source: "github", type: "github.pull_request.closed", occurredAt: "", actor: { kind: "person", github: "alice" }, refs: { repo: "acme/shop", pullRequest: unwanted.number } };
      const both = { ...deps, events: { get: (id: string) => Promise.resolve(id === closed.id ? closed : id === reverted.id ? reverted : undefined) } } as unknown as RoleDeps;
      const { waitForHarness: waitAgain } = harnessWaitTools(both, identity("ghs_pm", logins.pm), () => undefined);
      expect((await call(waitAgain, { repo: "acme/shop", pullRequest: unwanted.number, eventId: closed.id })).text).toMatch(/closed by a person/);
      const stays = await as("ghs_pm").getIssue("acme/shop", dropped);
      expect(stays.state).toBe("closed");
      expect(stays.labels.map((l) => l.name)).not.toContain(LABELS.blocked);
      // 改善の前は待ちを外さない。
      expect((await call(resume, { repo: "acme/shop", number: issue })).isError).toBe(true);
      // Outer の改善役が版を採ると、改善を待つ Issue にそう書き、PM はそれを見て待ちを外す。
      await announceImprovement({ ...deps, identity: identity("ghs_outer", logins.outer) }, "adopted builder v2", "outer:1");
      expect((await call(resume, { repo: "acme/shop", number: issue })).isError).toBe(false);
      expect((await as("ghs_pm").getIssue("acme/shop", issue)).labels.map((l) => l.name)).not.toContain(LABELS.blocked);
      // builder は、改善された harness での作り直しを新しい試みとして、予算を数え直す。
      expect(attemptOf(await as("ghs_builder").issueComments("acme/shop", issue), logins.pm)).toBe(1);
    } finally {
      await github.close();
    }
  });
});
