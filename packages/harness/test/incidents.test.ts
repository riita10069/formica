import { describe, expect, it } from "vitest";
import type { FormicaEvent } from "@formica/core";
import { findSignals, notOnDefaultBranch, readAlert, readCi, readDependabotPr, verifyCiFailure } from "../src/incidents.ts";
import { signalCleared } from "../src/roles/triage.ts";

const sha = "b".repeat(40);
const ok = <T>(value: T) => () => Promise.resolve(value);
const run = (over: Record<string, unknown> = {}) => ({ id: 70, name: "CI", path: ".github/workflows/ci.yml", event: "push", head_sha: sha, head_branch: "main", head_repository: { full_name: "acme/shop" }, check_suite_id: 7, status: "completed", conclusion: "failure", ...over });
const page = <T>(items: T[], complete = true) => ok({ items, complete });
const dependabotPr = { number: 9, title: "Bump vite from 6.1.0 to 6.2.1", state: "open", user: { login: "dependabot[bot]", type: "Bot" }, head: { sha, ref: "dependabot/npm_and_yarn/vite-6.2.1", repo: { full_name: "acme/shop" } } };

const github = (over: Record<string, unknown> = {}) =>
  ({
    defaultBranch: ok("main"),
    compareCommits: ok(({ status: "ahead", ahead_by: 2, behind_by: 0 })),
    recentCommits: ok([{ sha, commit: { message: "Fix the share page\n\nbody", committer: { date: "2026-12-06T00:00:00Z" } }, author: { login: "riita10069" } }]),
    checkRuns: ok(({ check_runs: [{ id: 1, name: "unit", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, output: { title: "1 failed" } }] })),
    workflowRuns: ok(({ workflow_runs: [run()] })),
    workflowRunsOfSuite: ok(({ workflow_runs: [run()] })),
    runArtifacts: ok(({ artifacts: [] })),
    jobLog: ok("line\n--- FAIL: TestShare"),
    checkSuites: ok(({ check_suites: [{ id: 7, app: { slug: "github-actions" }, status: "completed", conclusion: "failure" }, { id: 8, app: { slug: "gitguardian" }, status: "completed", conclusion: "failure" }] })),
    dependabotAlert: ok(({ state: "open", dependency: { package: { ecosystem: "npm", name: "vite" }, manifest_path: "web/package.json", scope: "development" }, security_advisory: { ghsa_id: "GHSA-1", severity: "high", summary: "Path traversal" }, security_vulnerability: { vulnerable_version_range: "< 6.2.1", first_patched_version: { identifier: "6.2.1" } } })),
    openDependabotAlerts: page([{ number: 3, state: "open", security_advisory: { severity: "high" }, dependency: { package: { ecosystem: "npm", name: "lodash" } } }]),
    codeScanningAlert: ok(({ state: "open", rule: { id: "go/sql-injection", security_severity_level: "high" }, tool: { name: "CodeQL" }, most_recent_instance: { ref: "refs/heads/main", location: { path: "internal/db.go", start_line: 10 }, message: { text: "query built from user input" } } })),
    openCodeScanningAlerts: page([]),
    openPullRequests: page([dependabotPr, { ...dependabotPr, number: 10, user: { login: "mallory", type: "User" } }]),
    getPullRequest: ok(dependabotPr),
    pullRequestFiles: ok(["web/package.json", "web/pnpm-lock.yaml"]),
    ...over,
  }) as unknown as Parameters<typeof readCi>[0];

describe("triage が障害を調べる道具", () => {
  it("既定のブランチの上に無い commit の CI は読まない", async () => {
    expect(await notOnDefaultBranch(github(), "acme/shop", sha)).toBeUndefined();
    expect(await notOnDefaultBranch(github({ compareCommits: ok({ status: "diverged", ahead_by: 1, behind_by: 1 }) }), "acme/shop", sha)).toContain("is not on acme/shop's default branch main");
    expect(await readCi(github({ compareCommits: ok({ status: "behind", ahead_by: 0, behind_by: 1 }) }), "acme/shop", sha)).toContain("is not on");
    expect(await readCi(github(), "acme/shop", sha)).toContain("--- FAIL: TestShare");
    expect(await notOnDefaultBranch(github(), "acme/shop", "main")).toContain("not a full commit SHA");
  });

  it("Dependabot の PR は、題とファイルと CI を読み、本文は読まない。ほかの人の PR は読まない", async () => {
    const report = await readDependabotPr(github(), "acme/shop", 9);
    expect(report).toContain("Bump vite from 6.1.0 to 6.2.1");
    expect(report).toContain("web/pnpm-lock.yaml");
    expect(await readDependabotPr(github({ getPullRequest: ok({ ...dependabotPr, user: { login: "mallory", type: "User" } }) }), "acme/shop", 10)).toContain("is not a pull request Dependabot opened");
  });

  it("alert は直すのに要る版と場所を読む", async () => {
    expect(await readAlert(github(), "acme/shop", "dependabot#3")).toContain("First patched version: 6.2.1");
    expect(await readAlert(github(), "acme/shop", "code_scanning#4")).toContain("internal/db.go:10");
    expect(await readAlert(github(), "acme/shop", "secret_scanning#1")).toContain("is not dependabot#<number>");
  });

  it("見回りは取りこぼした信号を、日ごとに決まる id のイベントにして返し、CI は固定層の App だけを数える", async () => {
    const { signals } = await findSignals(github(), "acme/shop", ["github-actions"], new Date("2026-12-06T09:00:00Z"));
    expect(signals.map((s) => s.event.id)).toEqual([
      "sweep:2026-12-06:acme/shop:dependabot#3",
      `sweep:2026-12-06:acme/shop:ci@${sha}:7`,
      "sweep:2026-12-06:acme/shop:dependabot-pr#9",
    ]);
    expect(signals.map((s) => s.event.actor)).toEqual([
      { kind: "system", name: "github-security" },
      { kind: "system", name: "github-ci" },
      { kind: "system", name: "dependabot" },
    ]);
    expect(signals[1]!.event.refs.incident).toBe("ci:acme/shop@main:.github/workflows/ci.yml");
    expect(signals[2]!.event.refs.incident).toBe("dependabot-pr:acme/shop#npm_and_yarn/vite");
  });

  it("見回りは、コメントや schedule で main に走った run と、fork のコードの run を CI の失敗に数えない", async () => {
    for (const over of [{ event: "issue_comment" }, { event: "schedule" }, { event: "workflow_dispatch" }, { event: "pull_request_target" }, { head_repository: { full_name: "mallory/shop" } }]) {
      const { signals } = await findSignals(github({ workflowRuns: ok({ workflow_runs: [run(over)] }) }), "acme/shop", ["github-actions"], new Date());
      expect(signals.filter((s) => s.event.type === "github.ci.failed")).toEqual([]);
    }
  });

  it("見回りは、読み切れなかった源と、終わっていないか走っていない CI を、消えたかどうか分からないものとして返す", async () => {
    const full = await findSignals(github({ openDependabotAlerts: page([], false), openPullRequests: page([], false) }), "acme/shop", ["github-actions"], new Date());
    expect(full.unknown).toEqual(["github-dependabot:acme/shop#", "dependabot-pr:acme/shop#"]);
    const running = await findSignals(github({ checkSuites: ok({ check_suites: [{ id: 7, app: { slug: "github-actions" }, status: "in_progress", conclusion: null }] }) }), "acme/shop", ["github-actions"], new Date());
    expect(running.unknown).toContain("ci:acme/shop@");
    const none = await findSignals(github({ checkSuites: ok({ check_suites: [] }) }), "acme/shop", ["github-actions"], new Date());
    expect(none.unknown).toContain("ci:acme/shop@");
    const green = await findSignals(github({ checkSuites: ok({ check_suites: [{ id: 7, app: { slug: "github-actions" }, status: "completed", conclusion: "success" }] }), workflowRuns: ok({ workflow_runs: [run({ conclusion: "success" })] }) }), "acme/shop", ["github-actions"], new Date());
    expect(green.unknown).toEqual([]);
    expect(green.passing).toEqual(["ci:acme/shop@main:.github/workflows/ci.yml"]);
    const key = "ci:acme/shop@main:.github/workflows/ci.yml";
    expect(signalCleared(key, "acme/shop", new Set(), green)).toBe(true);
    expect(signalCleared("ci:acme/shop@main:.github/workflows/e2e.yml", "acme/shop", new Set(), green)).toBe(false);
    expect(signalCleared(key, "acme/shop", new Set(), running)).toBe(false);
    expect(signalCleared("github-dependabot:acme/shop#3", "acme/shop", new Set(), full)).toBe(false);
    expect(signalCleared("github-code_scanning:acme/shop#4", "acme/shop", new Set(), full)).toBe(true);
    // 前の版の番号の鍵は、今の見回りに載らないので、消えたとは言えない。
    expect(signalCleared("dependabot-pr:acme/shop#9", "acme/shop", new Set(), green)).toBe(false);
  });

  it("同じ package の Dependabot の PR は一つの障害にし、同じ package の alert が開いていれば PR を拾わない", async () => {
    const again = { ...dependabotPr, number: 11, title: "Bump vite from 6.1.0 to 6.2.2", head: { ...dependabotPr.head, ref: "dependabot/npm_and_yarn/vite-6.2.2" } };
    const lodash = { ...dependabotPr, number: 12, title: "Bump lodash from 4.17.20 to 4.17.21", head: { ...dependabotPr.head, ref: "dependabot/npm_and_yarn/lodash-4.17.21" } };
    const { signals } = await findSignals(github({ openPullRequests: page([dependabotPr, again, lodash]) }), "acme/shop", ["github-actions"], new Date());
    expect(signals.filter((s) => s.event.type === "github.dependabot_pr.opened").map((s) => s.event.refs.pullRequest)).toEqual([9]);
  });

  it("既定のブランチの CI の失敗は、push か merge_group で同じリポジトリのコードから走った run だけを Issue にし、workflow ごとの鍵にする", async () => {
    const failed = (refs: Record<string, unknown> = {}): FormicaEvent => ({ id: "e", source: "github", type: "github.ci.failed", occurredAt: "", actor: { kind: "system", name: "github-ci" }, refs: { repo: "acme/shop", commit: sha, branch: "main", ciApp: "github-actions", checkSuite: 7, ...refs } });
    expect(await verifyCiFailure(github(), failed(), ["github-actions"])).toEqual({ incident: "ci:acme/shop@main:.github/workflows/ci.yml" });
    for (const event of ["issue_comment", "issues", "pull_request_target", "schedule", "workflow_dispatch"]) {
      expect(await verifyCiFailure(github({ workflowRunsOfSuite: ok({ workflow_runs: [run({ event })] }) }), failed(), ["github-actions"])).toContain(`started by ${event}`);
    }
    expect(await verifyCiFailure(github({ workflowRunsOfSuite: ok({ workflow_runs: [run({ head_repository: { full_name: "mallory/shop" } })] }) }), failed(), ["github-actions"])).toContain("mallory/shop");
    expect(await verifyCiFailure(github({ workflowRunsOfSuite: ok({ workflow_runs: [run({ conclusion: "action_required" })] }) }), failed(), ["github-actions"])).toContain("did not fail");
    expect(await verifyCiFailure(github(), failed({ checkSuite: undefined }), ["github-actions"])).toContain("names no check suite");
    expect(await verifyCiFailure(github(), failed({ ciApp: "someones-app" }), ["github-actions"])).toContain("is not a CI App");
    expect(await verifyCiFailure(github(), failed({ branch: "feature" }), ["github-actions"])).toContain("not on acme/shop's default branch");
    expect(await verifyCiFailure(github({ compareCommits: ok({ status: "diverged", ahead_by: 1, behind_by: 1 }) }), failed(), ["github-actions"])).toContain("is not on");
    // Actions のほかの App は何で走ったかを読めないので、固定層が数える App を信じ、App ごとの鍵にする。
    expect(await verifyCiFailure(github(), failed({ ciApp: "circleci-checks", checkSuite: undefined }), ["github-actions", "circleci-checks"])).toEqual({ incident: "ci:acme/shop@main:circleci-checks" });
  });

  it("alert を読めない App でも、ほかの信号は拾い、読めなかったことを返す", async () => {
    const { signals, unreadable, unknown } = await findSignals(github({ openDependabotAlerts: () => Promise.reject(new Error("403")) }), "acme/shop", ["github-actions"], new Date());
    expect(unreadable[0]).toContain("Dependabot alerts");
    expect(unknown).toEqual(["github-dependabot:acme/shop#"]);
    expect(signals.length).toBe(2);
  });
});
