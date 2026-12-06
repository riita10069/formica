import { describe, expect, it } from "vitest";
import { findSignals, notOnDefaultBranch, readAlert, readCi, readDependabotPr } from "../src/incidents.ts";

const sha = "b".repeat(40);
const ok = <T>(value: T) => () => Promise.resolve(value);
const dependabotPr = { number: 9, title: "Bump vite from 6.1.0 to 6.2.1", state: "open", user: { login: "dependabot[bot]", type: "Bot" }, head: { sha, ref: "dependabot/npm_and_yarn/vite-6.2.1", repo: { full_name: "acme/shop" } } };

const github = (over: Record<string, unknown> = {}) =>
  ({
    defaultBranch: ok("main"),
    compareCommits: ok(({ status: "ahead", ahead_by: 2, behind_by: 0 })),
    recentCommits: ok([{ sha, commit: { message: "Fix the share page\n\nbody", committer: { date: "2026-12-06T00:00:00Z" } }, author: { login: "riita10069" } }]),
    checkRuns: ok(({ check_runs: [{ id: 1, name: "unit", status: "completed", conclusion: "failure", app: { slug: "github-actions" }, output: { title: "1 failed" } }] })),
    workflowRuns: ok(({ workflow_runs: [] })),
    runArtifacts: ok(({ artifacts: [] })),
    jobLog: ok("line\n--- FAIL: TestShare"),
    checkSuites: ok(({ check_suites: [{ app: { slug: "github-actions" }, status: "completed", conclusion: "failure" }, { app: { slug: "gitguardian" }, status: "completed", conclusion: "failure" }] })),
    dependabotAlert: ok(({ state: "open", dependency: { package: { ecosystem: "npm", name: "vite" }, manifest_path: "web/package.json", scope: "development" }, security_advisory: { ghsa_id: "GHSA-1", severity: "high", summary: "Path traversal" }, security_vulnerability: { vulnerable_version_range: "< 6.2.1", first_patched_version: { identifier: "6.2.1" } } })),
    openDependabotAlerts: ok([{ number: 3, state: "open", security_advisory: { severity: "high" } }]),
    codeScanningAlert: ok(({ state: "open", rule: { id: "go/sql-injection", security_severity_level: "high" }, tool: { name: "CodeQL" }, most_recent_instance: { ref: "refs/heads/main", location: { path: "internal/db.go", start_line: 10 }, message: { text: "query built from user input" } } })),
    openCodeScanningAlerts: ok([]),
    openPullRequests: ok([dependabotPr, { ...dependabotPr, number: 10, user: { login: "mallory", type: "User" } }]),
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
      `sweep:2026-12-06:acme/shop:ci@${sha}:github-actions`,
      "sweep:2026-12-06:acme/shop:dependabot-pr#9",
    ]);
    expect(signals.map((s) => s.event.actor)).toEqual([
      { kind: "system", name: "github-security" },
      { kind: "system", name: "github-ci" },
      { kind: "system", name: "dependabot" },
    ]);
    expect(signals[1]!.event.refs.incident).toBe("ci:acme/shop@main");
  });

  it("alert を読めない App でも、ほかの信号は拾い、読めなかったことを返す", async () => {
    const { signals, unreadable } = await findSignals(github({ openDependabotAlerts: () => Promise.reject(new Error("403")) }), "acme/shop", ["github-actions"], new Date());
    expect(unreadable[0]).toContain("Dependabot alerts");
    expect(signals.length).toBe(2);
  });
});
