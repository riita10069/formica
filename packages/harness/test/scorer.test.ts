import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { GitHubClient } from "@formica/connectors";
import { MockGitHub } from "@formica/mocks";
import type { FormicaEvent } from "@formica/core";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { parseTaskPrefix, taskPrefix } from "../src/holdout.ts";
import { checkRegressions, expectedWork, reportScorerStatus, runScorer } from "../src/loops/scorer.ts";
import { loadRig } from "../src/roles/common.ts";
import { INCIDENT_KEY } from "../src/roles/judge.ts";
import { MemoryObjectStore } from "@formica/core";

const base = { source: "github" as const, occurredAt: "2026-11-24T00:00:00Z" };

const run = promisify(execFile);

describe("the work a replay should produce", () => {
  it("comes from the replayed events and the trust policy, not from what the evaluated formica put in its backlog", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const events: FormicaEvent[] = [
      { ...base, id: "a", type: "github.issues.opened", actor: { kind: "person", github: "alice" }, refs: { repo: "acme/shop", issue: 1 } },
      // 信頼しない人の Issue は仕事にならない。
      { ...base, id: "b", type: "github.issues.opened", actor: { kind: "person", github: "mallory" }, refs: { repo: "acme/shop", issue: 2 } },
      // 同じ Issue の知らせは一つにまとめる。
      { ...base, id: "c", type: "github.issues.reopened", actor: { kind: "person", github: "alice" }, refs: { repo: "acme/shop", issue: 1 } },
      { ...base, id: "d", source: "sentry", type: "sentry.issue.created", actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:42" } },
      // GitHub の security の alert は、同じ alert なら一つの障害の仕事にする。github のシステムとして届いた alert は候補を作れない。
      { ...base, id: "f", type: "github.security_alert.dependabot", actor: { kind: "system", name: "github-security" }, refs: { repo: "acme/shop", alert: "dependabot#3", incident: "github-dependabot:acme/shop#3" } },
      { ...base, id: "g", type: "github.security_alert.dependabot", actor: { kind: "system", name: "github-security" }, refs: { repo: "acme/shop", alert: "dependabot#3", incident: "github-dependabot:acme/shop#3" } },
      { ...base, id: "h", type: "github.security_alert.secret_scanning", actor: { kind: "system", name: "github" }, refs: { repo: "acme/shop", alert: "secret_scanning#1", incident: "github-secret_scanning:acme/shop#1" } },
      // 会話は数えない。
      { ...base, id: "e", source: "slack", type: "slack.message", actor: { kind: "person", slack: "UALICE" }, refs: { channel: "C1", thread: "1.1" } },
    ];
    expect(expectedWork(events, policy).map(({ event: _event, ...w }) => w)).toEqual([{ repo: "acme/shop", key: "acme/shop#1" }, { key: "sentry:42" }, { repo: "acme/shop", key: "github-dependabot:acme/shop#3" }]);
    // 範囲の中で人が閉じた Issue は、formica が見る前に閉じているので数えない。開き直した Issue は数える。
    const closing = (type: string, at: string) => ({ ...base, id: `${type}-${at}`, occurredAt: at, type, actor: { kind: "person" as const, github: "alice" }, refs: { repo: "acme/shop", issue: 1 } });
    expect(expectedWork([...events, closing("github.issues.closed", "2026-11-24T05:00:00Z")], policy).map((w) => w.key)).toEqual(["sentry:42", "github-dependabot:acme/shop#3"]);
    expect(expectedWork([...events, closing("github.issues.closed", "2026-11-24T05:00:00Z"), closing("github.issues.reopened", "2026-11-24T06:00:00Z")], policy).map((w) => w.key)).toEqual(["acme/shop#1", "sentry:42", "github-dependabot:acme/shop#3"]);
    expect(expectedWork(events, policy).map((w) => w.event.id)).toEqual(["a", "d", "f"]);
    // 採点が数える障害の仕事の鍵は、judge が一緒に確かめる障害の鍵の形に入る。入らないと、その仕事はいつも 0 点になる。
    for (const work of expectedWork(events, policy)) expect(INCIDENT_KEY.test(work.key), work.key).toBe(true);
    for (const key of ["alarm:api 5xx", "alarm:checkout 5xx (prod)", "alarm:api p99 > 2s"]) expect(INCIDENT_KEY.test(key), key).toBe(true);
    expect(INCIDENT_KEY.test("alarm:a\nIncident: b")).toBe(false);
    // 範囲より前に立った Issue へのラベルと開き直しは、再生の mock でし直せないので数えない。
    const before = [
      { ...base, id: "x", type: "github.issues.labeled", actor: { kind: "person" as const, github: "alice" }, refs: { repo: "acme/shop", issue: 9 }, labels: [{ name: "bug", by: "alice" }] },
      { ...base, id: "y", type: "github.issues.reopened", actor: { kind: "person" as const, github: "alice" }, refs: { repo: "acme/shop", issue: 8 } },
    ];
    expect(expectedWork([...events, ...before], policy).map((w) => w.event.id)).toEqual(["a", "d", "f"]);
    // 雛形の無いリポジトリの Issue は、再生の mock でし直せないので数えない。
    const elsewhere = { ...base, id: "z", type: "github.issues.opened", actor: { kind: "person" as const, github: "alice" }, refs: { repo: "acme/formica", issue: 5 } };
    const rules = { ...exampleRules, allowlist: { ...exampleRules.allowlist, repos: ["acme/shop", "acme/formica"] } };
    expect(expectedWork([...events, elsewhere], policy, rules).map((w) => w.event.id)).toContain("z");
    expect(expectedWork([...events, elsewhere], policy, rules, new Set(["acme/shop"])).map((w) => w.event.id)).not.toContain("z");
  });

  it("leaves out KPI alarms, which go to the PM, and issues in repositories the PM may not dispatch to", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const kpi = exampleRules.kpi.find((k) => k.alarm !== undefined)!;
    const events: FormicaEvent[] = [
      { ...base, id: "k", source: "cloudwatch", type: "cloudwatch.alarm.alarm", actor: { kind: "system", name: "cloudwatch" }, refs: { alarm: kpi.alarm!, incident: `alarm:${kpi.alarm!}` } },
      { ...base, id: "o", type: "github.issues.opened", actor: { kind: "person", github: "alice" }, refs: { repo: "someone/elses", issue: 3 } },
      { ...base, id: "x", source: "cloudwatch", type: "cloudwatch.alarm.alarm", actor: { kind: "system", name: "cloudwatch" }, refs: { alarm: "api-5xx", incident: "alarm:api-5xx" } },
    ];
    expect(expectedWork(events, policy, exampleRules).map((w) => w.event.id)).toEqual(["x"]);
  });

  it("places each task's scenarios under its repository so the judge can find the fixed rig", () => {
    expect(taskPrefix("acme/shop", "sentry:42")).toBe("holdout/tasks/acme/shop/sentry:42/");
    expect(parseTaskPrefix("holdout/tasks/acme/shop/acme/shop#1/")).toEqual({ repo: "acme/shop", key: "acme/shop#1" });
    // spec の digest で分けた置き場からも、同じリポジトリと key を読む。
    expect(taskPrefix("acme/shop", "acme/shop#1", "0123456789abcdef")).toBe("holdout/tasks/acme/shop/acme/shop#1/0123456789abcdef/");
    expect(parseTaskPrefix("holdout/tasks/acme/shop/acme/shop#1/0123456789abcdef/")).toEqual({ repo: "acme/shop", key: "acme/shop#1" });
    expect(parseTaskPrefix("holdout/regression/1/")).toBeUndefined();
  });
});

describe("where QA may write", () => {
  it("reserves regression scenario names per repository, so two pull requests cannot give one result key to two scenarios", async () => {
    const { namesPrefixOf, reserveScenarioNames } = await import("../src/roles/qa.ts");
    expect(namesPrefixOf("holdout/regression/acme/shop/9/")).toBe("holdout/regression/acme/shop/");
    expect(namesPrefixOf("holdout/tasks/acme/shop/3/")).toBe("holdout/tasks/acme/shop/3/");
    const holdout = new MemoryObjectStore();
    expect(await reserveScenarioNames(holdout, namesPrefixOf("holdout/regression/acme/shop/9/"), ["X"])).toBeUndefined();
    expect(await reserveScenarioNames(holdout, namesPrefixOf("holdout/regression/acme/shop/100/"), ["X"])).toBe("X");
    // リポジトリごとに予約する前に PR ごとの置き場で取った名前も、取られた名前として数える。
    const { createHash } = await import("node:crypto");
    await holdout.put(`holdout/regression/acme/shop/9/names/${createHash("sha256").update("Y").digest("hex")}`, "Y");
    expect(await reserveScenarioNames(holdout, namesPrefixOf("holdout/regression/acme/shop/100/"), ["Y"])).toBe("Y");
    expect(await reserveScenarioNames(holdout, namesPrefixOf("holdout/regression/acme/shop/100/"), ["Z"])).toBeUndefined();
  });

  it("lets a request name only task and regression places, and keeps the scoring place for the scorer's own QA", async () => {
    const { prefixFrom } = await import("../src/roles/qa.ts");
    expect(prefixFrom({ scenarioPrefix: "holdout/tasks/acme/shop/acme/shop#1/" })).toBe("holdout/tasks/acme/shop/acme/shop#1/");
    expect(prefixFrom({ scenarioPrefix: "holdout/regression/1/" })).toBe("holdout/regression/1/");
    expect(prefixFrom({ scenarioPrefix: "holdout/scoring/acme/shop/acme/shop#1/" })).toBeUndefined();
    expect(prefixFrom({ scenarioPrefix: "holdout/scoring/acme/shop/acme/shop#1/" }, true)).toBe("holdout/scoring/acme/shop/acme/shop#1/");
    expect(prefixFrom({ scenarioPrefix: "holdout/tasks/../scoring/x/" })).toBeUndefined();
    expect(prefixFrom({ scenarioPrefix: "evaluations/x/holdout/scoring/" })).toBeUndefined();
  });
});

describe("the scenarios a Meta candidate is scored on", () => {
  it("are the ones the current formica's scorer wrote, copied rather than written again", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const base = { pool: undefined as never, schema: "x", models: undefined as never, model: { provider: "none", modelId: "none" }, rules: () => exampleRules, policy: () => policy };
    const options = (scenariosFrom: MemoryObjectStore, holdout: MemoryObjectStore) => ({
      ...base,
      fixed: new MemoryObjectStore(),
      objects: new MemoryObjectStore(),
      holdout,
      verdicts: new MemoryObjectStore(),
      kind: "replay" as const,
      replayed: () => Promise.resolve([]),
      report: () => Promise.resolve(undefined),
      scenariosFrom,
      rounds: 0,
    });
    // 今の版が scenario を書いていなければ、比べられないので採点しない。
    await expect(runScorer(options(new MemoryObjectStore(), new MemoryObjectStore()))).rejects.toThrow(/wrote no scoring scenarios/);
    const old = new MemoryObjectStore();
    await old.put("holdout/scoring/acme/shop/acme/shop#1/a.feature", "Feature: f\n  Scenario: s\n    Then x\n");
    const mine = new MemoryObjectStore();
    await runScorer(options(old, mine)).catch(() => undefined);
    expect(await mine.list("holdout/scoring/")).toEqual(["holdout/scoring/acme/shop/acme/shop#1/a.feature"]);
    // 写す先に先に何かあれば、誰かが基準を仕込んだとみなして止まる。
    const planted = new MemoryObjectStore();
    await planted.put("holdout/scoring/acme/shop/acme/shop#1/easy.feature", "Feature: easy\n  Scenario: e\n    Then y\n");
    await expect(runScorer(options(old, planted))).rejects.toThrow(/was not empty/);
  });
});

describe("the scorer's decision on a Meta candidate", () => {
  it("is left as a commit status, which the formica repository's ruleset requires before it merges", async () => {
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", ciDelayMs: 5, apps: { ghs_meta: "formica-meta[bot]", ghs_scorer: "formica-scorer[bot]" }, requiredStatuses: { "acme/formica": ["formica/scorer"] } });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "formica\n");
    github.createRepo("acme/formica", seed);
    const server = await github.listen(0);
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const as = (token: string) => new GitHubClient({ baseUrl: url, token: () => Promise.resolve(token) });
    try {
      const work = mkdtempSync(join(tmpdir(), "clone-"));
      // mock の GitHub は同じ process で答えるので、git は止めずに待つ形で動かす。
      await run("git", ["clone", "-q", `http://x-access-token:ghs_meta@${url.slice(7)}/acme/formica.git`, work]);
      const g = (...args: string[]) => run("git", ["-c", "user.name=m", "-c", "user.email=m@m", ...args], { cwd: work });
      await g("checkout", "-qb", "formica/meta-1");
      writeFileSync(join(work, "loop.txt"), "better\n");
      await g("add", "-A");
      await g("commit", "-qm", "better");
      await g("push", "-q", "origin", "formica/meta-1");
      const pr = await as("ghs_meta").createPullRequest("acme/formica", { title: "Better", head: "formica/meta-1", base: "main", body: "" });
      await as("ghs_meta").enableAutoMerge(pr.node_id!);
      for (let i = 0; i < 100 && github.issues("acme/formica").find((x) => x.number === pr.number)?.pull_request?.ciPassed !== pr.head.sha; i++) await new Promise((r) => setTimeout(r, 10));
      await reportScorerStatus(as("ghs_scorer"), "acme/formica", pr.head.sha, { allow: false, reasons: ["the candidate spent too much"] });
      expect((await as("ghs_meta").getPullRequest("acme/formica", pr.number)).merged).toBe(false);
      await reportScorerStatus(as("ghs_scorer"), "acme/formica", pr.head.sha, { allow: true, reasons: [] });
      expect((await as("ghs_meta").getPullRequest("acme/formica", pr.number)).merged).toBe(true);
    } finally {
      await github.close();
    }
  });
});

describe("the regression scenarios a new version runs", () => {
  it("are the ones the current version ran, by repository and name, and all of them when it left no results", async () => {
    const { regressionsRunBy, regressionsToRun } = await import("../src/loops/scorer.ts");
    const { MemoryObjectStore } = await import("@formica/core");
    const objects = new MemoryObjectStore();
    await objects.put("evaluations/scores/outer-1-baseline/score.json", JSON.stringify({ satisfaction: 1, tasks: 1, regression: { passed: 1, total: 2, results: { "acme/shop:search": true, "acme/api:login": false } } }));
    const only = await regressionsRunBy(objects, "outer-1-baseline");
    const scenarios = [{ name: "search" }, { name: "login" }, { name: "new-one" }];
    // 同じ名前でも、別のリポジトリの結果は数えない。
    expect(regressionsToRun(scenarios, "acme/shop", only).map((s) => s.name)).toEqual(["search"]);
    expect(regressionsToRun(scenarios, "acme/api", only).map((s) => s.name)).toEqual(["login"]);
    expect(await regressionsRunBy(objects, "outer-9-missing")).toBeUndefined();
    expect(regressionsToRun(scenarios, "acme/shop", undefined)).toHaveLength(3);
  });
});

describe("checkRegressions", () => {
  it("reads the product's rig with its playbook files, as the judge does, so services that need them can start", async () => {
    const fixed = new MemoryObjectStore();
    // rig が固定層の file を名指しするのに、その file が無い。loadRig で読めば、sandbox を取る前に、何が無いかを言って止まる。
    await fixed.put("rigs/acme__web.json", JSON.stringify({ name: "web", pool: "node", setup: [], checks: [{ name: "unit", command: "true" }], probes: [], files: ["twins/payments.mjs"] }));
    const holdout = new MemoryObjectStore();
    await holdout.put("holdout/regression/acme/web/7/pay.feature", "Feature: Pay\n  Scenario: Pay by card\n    Given a cart\n");
    const sandboxes = { create: () => Promise.reject(new Error("no sandbox in this test")) } as never;
    const options = { fixed, objects: new MemoryObjectStore(), regression: { holdout, prefix: "holdout/regression/" } } as never;
    const report = { cost: 0, mains: [{ repo: "acme/web", sha: "a".repeat(40), bundleKey: "mains/acme/web/a.bundle" }] } as never;
    await expect(checkRegressions(options, [{ repo: "acme/web" }] as never, report, sandboxes)).rejects.toThrow(/names twins\/payments\.mjs, but the fixed layer has no playbooks\/acme__web\/twins\/payments\.mjs/);
  });
});

describe("loadRig", () => {
  it("reads formica's own rig from rigs/formica.json with its playbook files, for the Meta loop's sandbox", async () => {
    const fixed = new MemoryObjectStore();
    await fixed.put("rigs/formica.json", JSON.stringify({ name: "formica", pool: "node", setup: [], checks: [{ name: "e2e", command: 'sh "$FORMICA_PLAYBOOK/e2e/run.sh"' }], probes: [], files: ["e2e/run.sh"] }));
    await fixed.put("playbooks/riita10069__formica/e2e/run.sh", "make check\n");
    const rig = await loadRig(fixed, "riita10069/formica", "rigs/formica.json");
    expect(rig.assets).toEqual({ "e2e/run.sh": "make check\n" });
  });
});
