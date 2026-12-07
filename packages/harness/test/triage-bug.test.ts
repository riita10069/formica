import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { DirectoryObjectStore } from "@formica/adapters";
import { GitHubClient } from "@formica/connectors";
import { MemoryObjectStore } from "@formica/core";
import { MockGitHub } from "@formica/mocks";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { createRemoteReplyTask } from "../src/remote.ts";
import type { RoleDeps } from "../src/roles/common.ts";
import { incidentKeys } from "../src/extensions/github.ts";
import { triageRole } from "../src/roles/triage.ts";

let github: MockGitHub;
let server: Server;
let base = "";
beforeAll(async () => {
  github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", apps: { ghs_triage: "formica-triage[bot]" } });
  const seed = mkdtempSync(join(tmpdir(), "seed-"));
  writeFileSync(join(seed, "README.md"), "formica\n");
  github.createRepo("acme/formica", seed);
  github.createRepo("acme/shop", seed);
  github.createRepo("acme/web", seed);
  server = await github.listen(0);
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(() => github.close());

describe("triage and formica's own bugs", () => {
  it("reports a bug in formica to formica's repository as the person who ran into it saw it, once per bug, and never with a secret", async () => {
    const files = await loadPolicyFiles();
    // formica 自身のリポジトリは、Meta が直すのと同じく allowlist に載る。製品の作業とは別の Issue として立てる。
    const rules = { ...exampleRules, allowlist: { ...exampleRules.allowlist, repos: [...exampleRules.allowlist.repos, "acme/formica"] } };
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules, tools: TOOL_CATALOG });
    const faux = fauxProvider({ provider: "faux-triage-bug" });
    const models = createModels();
    models.setProvider(faux.provider);
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 1000 });
    const store = { put: () => Promise.resolve(), get: () => Promise.resolve(undefined), record: () => Promise.resolve(), since: () => Promise.resolve([]), expect: () => Promise.resolve(), find: () => Promise.resolve(undefined) };
    const deps: RoleDeps = {
      models,
      model: { provider: "faux-triage-bug", modelId: faux.getModel().id },
      rules: () => rules,
      policy: () => policy,
      objects: new MemoryObjectStore(),
      fixed: new DirectoryObjectStore(fileURLToPath(new URL("../../../fixed-layer/examples/", import.meta.url))),
      router,
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) } as never,
      events: store,
      formicaRepo: "acme/formica",
      identity: { login: "formica-triage[bot]", github: new GitHubClient({ baseUrl: base, token: () => Promise.resolve("ghs_triage") }), git: { baseUrl: base, token: () => Promise.resolve("ghs_triage") } },
    };
    const directory = { create: () => Promise.resolve(), send: () => Promise.resolve() } as never;
    const services = { sessionId: "triage", directory };
    const opened = await triageRole(deps).open({ sessionId: "triage", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
    const root = await opened.harness.root(context);
    const report = {
      title: "A builder session is stuck waiting for a worker",
      observed: "Issue acme/shop#5 stayed assigned to the builder for 20 minutes and nothing happened on it.",
      expected: "The builder starts working on an assigned issue within a few minutes.",
      steps: ["Open an issue on acme/shop", "Let the PM write the spec and the planner plan it", "Watch the builder take it"],
      impact: "Every product issue waits; nobody gets a pull request.",
      evidence: "patrol: formica's builder session builder-acme-shop-5-1 is stuck: waiting for a worker for 1200 s",
    };
    try {
      faux.setResponses([
        // 同じ回に同じ不具合を二度知らせても、Issue は一つ。
        fauxAssistantMessage([fauxToolCall("report_formica_bug", report), fauxToolCall("report_formica_bug", { ...report, observed: "It also stuck builder-acme-shop-5-2 at the same time." })], { stopReason: "toolUse" }),
        // 同じ不具合をもう一度知らせても、Issue は増やさず、また起きたことを書き足す。
        fauxAssistantMessage(fauxToolCall("report_formica_bug", { ...report, observed: "It happened again on acme/shop#6." }), { stopReason: "toolUse" }),
        // 秘密に見えるものは書かせない。
        fauxAssistantMessage(fauxToolCall("report_formica_bug", { ...report, title: "The harness printed a credential in its error", evidence: "token=ghp_abcdefghijklmnopqrstuvwxyz0123456789" }), { stopReason: "toolUse" }),
        // 手順の欄に書いた token も書かせない。
        fauxAssistantMessage(fauxToolCall("report_formica_bug", { ...report, title: "The patrol call fails with my token", steps: ["curl -H 'Authorization: Bearer ghp_abcdefghijklmnopqrstuvwxyz0123456789' http://patrol"] }), { stopReason: "toolUse" }),
        // formica 自身のリポジトリの Issue は、製品の仕事として受けない。
        fauxAssistantMessage(fauxToolCall("mark_triaged", { repo: "acme/formica", number: 1, kind: "fix" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Reported."),
      ]);
      await (await root.submit({ type: "input", content: "The patrol says a builder session is stuck." }, context)).wait(context);
      const formica = github.issues("acme/formica");
      expect(formica).toHaveLength(1);
      expect(formica[0]!.title).toBe(report.title);
      expect(formica[0]!.body).toContain("### What I saw");
      expect(formica[0]!.body).toContain("### Who it affects");
      expect(formica[0]!.labels.map((l) => l.name)).toContain("formica:bug");
      // formica の不具合は製品の流れに入れない。triaged の合図があると、PM が spec を書いて ready にし、WIP の枠を使い続ける。
      expect(formica[0]!.labels.map((l) => l.name)).not.toContain("formica:triaged");
      expect(formica[0]!.comments.map((c) => c.body).join("\n")).toContain("It happened again on acme/shop#6.");
      // 製品のリポジトリには立てない。
      expect(github.issues("acme/shop")).toHaveLength(0);
      // 直して閉じた不具合がまた起きたら、閉じた Issue を返さずに新しい Issue を立てる。
      formica[0]!.state = "closed";
      faux.setResponses([fauxAssistantMessage(fauxToolCall("report_formica_bug", { ...report, observed: "It came back after the fix on acme/shop#9." }), { stopReason: "toolUse" }), fauxAssistantMessage("Reported.")]);
      await (await root.submit({ type: "input", content: "The patrol says it is stuck again." }, context)).wait(context);
      expect(github.issues("acme/formica").map((i) => i.state)).toEqual(["closed", "open"]);
      const { items } = await root.entries({ order: "ascending" }, 500, undefined, context);
      expect(JSON.stringify(items)).toContain("looks like it holds a secret");
      expect(JSON.stringify(items)).toContain("acme/formica is formica itself");
      expect(JSON.stringify(github.issues("acme/formica"))).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz0123456789");
    } finally {
      await opened.harness.close(context);
      await router.close(context);
    }
  });
});

describe("triage and incidents", () => {
  it("files one issue for incidents it grouped, ties every grouped incident to the open issue, and notes there when only one comes back", async () => {
    const files = await loadPolicyFiles();
    // 二つ目の製品を allowlist に入れ、障害の Issue を別の製品に立てられないことも確かめる。
    const twoProducts = { ...exampleRules, allowlist: { ...exampleRules.allowlist, repos: [...exampleRules.allowlist.repos, "acme/web"] } };
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: twoProducts, tools: TOOL_CATALOG });
    const faux = fauxProvider({ provider: "faux-triage-incident" });
    const models = createModels();
    models.setProvider(faux.provider);
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 1000 });
    const at = "2026-11-26T00:00:00Z";
    const known = new Map([
      ["sentry-a", { id: "sentry-a", source: "sentry", type: "sentry.issue.created", occurredAt: at, actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:a" } }],
      // connector が作るのと同じく、Sentry と alarm のイベントはリポジトリを名指さない。security の alert は名指す。
      ["alarm-b", { id: "alarm-b", source: "cloudwatch", type: "cloudwatch.alarm.alarm", occurredAt: at, actor: { kind: "system", name: "cloudwatch" }, refs: { incident: "alarm:b" } }],
      ["alert-s", { id: "alert-s", source: "github", type: "github.security_alert.dependabot", occurredAt: at, actor: { kind: "system", name: "github-security" }, refs: { repo: "acme/shop", alert: "dependabot#1", incident: "github-dependabot:acme/shop#1" } }],
      ["sentry-a-2", { id: "sentry-a-2", source: "sentry", type: "sentry.issue.created", occurredAt: at, actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:a" } }],
      ["sentry-c", { id: "sentry-c", source: "sentry", type: "sentry.issue.created", occurredAt: at, actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:c" } }],
      ["sentry-d", { id: "sentry-d", source: "sentry", type: "sentry.issue.created", occurredAt: at, actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:d" } }],
      ["sentry-d-2", { id: "sentry-d-2", source: "sentry", type: "sentry.issue.created", occurredAt: at, actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:d" } }],
      ["sentry-x", { id: "sentry-x", source: "sentry", type: "sentry.issue.created", occurredAt: at, actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:x" } }],
      ["sentry-x-2", { id: "sentry-x-2", source: "sentry", type: "sentry.issue.created", occurredAt: at, actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:x" } }],
      ["alert-s2", { id: "alert-s2", source: "github", type: "github.security_alert.dependabot", occurredAt: at, actor: { kind: "system", name: "github-security" }, refs: { repo: "acme/shop", alert: "dependabot#9", incident: "github-dependabot:acme/shop#9" } }],
      ["alert-w", { id: "alert-w", source: "github", type: "github.security_alert.dependabot", occurredAt: at, actor: { kind: "system", name: "github-security" }, refs: { repo: "acme/web", alert: "dependabot#2", incident: "github-dependabot:acme/web#2" } }],
      ["alarm-pub", { id: "alarm-pub", source: "cloudwatch", type: "cloudwatch.alarm.alarm", occurredAt: at, actor: { kind: "system", name: "cloudwatch" }, refs: { incident: "alarm:pub" } }],
      ["sentry-pii", { id: "sentry-pii", source: "sentry", type: "sentry.issue.created", occurredAt: at, actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:pii" } }],
      ["sentry-crash", { id: "sentry-crash", source: "sentry", type: "sentry.issue.created", occurredAt: at, actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:crash" } }],
      ["sentry-crash-2", { id: "sentry-crash-2", source: "sentry", type: "sentry.issue.created", occurredAt: at, actor: { kind: "system", name: "sentry" }, refs: { incident: "sentry:crash" } }],
    ]);
    const store = { put: () => Promise.resolve(), get: (id: string) => Promise.resolve(known.get(id)), record: () => Promise.resolve(), since: () => Promise.resolve([]), expect: () => Promise.resolve(), find: () => Promise.resolve(undefined) };
    const deps: RoleDeps = {
      models,
      model: { provider: "faux-triage-incident", modelId: faux.getModel().id },
      rules: () => twoProducts,
      policy: () => policy,
      objects: new MemoryObjectStore(),
      fixed: new DirectoryObjectStore(fileURLToPath(new URL("../../../fixed-layer/examples/", import.meta.url))),
      router,
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) } as never,
      events: store as never,
      identity: { login: "formica-triage[bot]", github: new GitHubClient({ baseUrl: base, token: () => Promise.resolve("ghs_triage") }), git: { baseUrl: base, token: () => Promise.resolve("ghs_triage") } },
    };
    const directory = { create: () => Promise.resolve(), send: () => Promise.resolve() } as never;
    const services = { sessionId: "triage-incidents", directory };
    const opened = await triageRole(deps).open({ sessionId: "triage-incidents", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
    const root = await opened.harness.root(context);
    const incident = { repo: "acme/shop", kind: "fix", title: "Checkout fails", summary: "The checkout errors and its alarm fire together." };
    const before = github.issues("acme/shop").length;
    try {
      faux.setResponses([
        // Sentry の A と alarm の B を一つの障害にまとめる。鍵は並べて先の alarm:b になる。
        fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, eventIds: ["sentry-a", "alarm-b"] }), { stopReason: "toolUse" }),
        // A だけがまた届いても、同じ Issue に書く。
        fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, eventIds: ["sentry-a-2"] }), { stopReason: "toolUse" }),
        // 開いている Issue に書き足すときも、新しくまとめた C をその Issue に結び付け、C だけが届いても同じ Issue に書く。
        fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, eventIds: ["sentry-a", "sentry-c"] }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, eventIds: ["sentry-c"] }), { stopReason: "toolUse" }),
        // 別の障害 D は別の Issue にする。同じ障害のイベントを同じ回に二つに分けて呼んでも、Issue は一つ。
        fauxAssistantMessage([fauxToolCall("open_incident_issue", { ...incident, title: "Search fails", eventIds: ["sentry-d"] }), fauxToolCall("open_incident_issue", { ...incident, title: "Search fails", eventIds: ["sentry-d-2"] })], { stopReason: "toolUse" }),
        fauxAssistantMessage("Filed."),
      ]);
      await (await root.submit({ type: "input", content: "Checkout is failing." }, context)).wait(context);
      const issues = github.issues("acme/shop").slice(before);
      expect(issues).toHaveLength(2);
      expect(issues[0]!.comments.filter((c) => c.body.includes("seen again"))).toHaveLength(3);
      // あとからまとめた C の鍵も、judge が読む節の形でコメントに書く。
      expect(issues[0]!.comments.flatMap((c) => incidentKeys(c.body))).toContain("sentry:c");
      // 一つ目の Issue を閉じたあと、A と D をまとめて渡すと、閉じた Issue ではなく開いている D の Issue に書く。
      issues[0]!.state = "closed";
      faux.setResponses([fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, eventIds: ["sentry-a", "sentry-d"] }), { stopReason: "toolUse" }), fauxAssistantMessage("Noted.")]);
      await (await root.submit({ type: "input", content: "Both are failing again." }, context)).wait(context);
      expect(github.issues("acme/shop").slice(before)).toHaveLength(2);
      expect(issues[1]!.comments.map((c) => c.body).join("\n")).toContain("seen again");
      // イベントが名指すリポジトリと違う製品には、障害の Issue を立てない。
      faux.setResponses([fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, repo: "acme/web", title: "Elsewhere", eventIds: ["alert-s"] }), { stopReason: "toolUse" }), fauxAssistantMessage("Tried.")]);
      await (await root.submit({ type: "input", content: "File it in the web store." }, context)).wait(context);
      expect(github.issues("acme/web").some((i) => i.title === "Elsewhere")).toBe(false);
      expect(JSON.stringify((await root.entries({ order: "ascending" }, 2000, undefined, context)).items)).toContain("Some of these events are about acme/shop");
      // 別のリポジトリのイベントを混ぜても、その Issue には入れない。
      faux.setResponses([fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, eventIds: ["alert-s", "alert-w"] }), { stopReason: "toolUse" }), fauxAssistantMessage("Tried.")]);
      await (await root.submit({ type: "input", content: "Both stores fail." }, context)).wait(context);
      expect(JSON.stringify((await root.entries({ order: "ascending" }, 2000, undefined, context)).items)).toContain("Some of these events are about acme/web");
      // ほかの開いた Issue が受け持つ D の鍵は、C の Issue のコメントに書かない。
      const reopenFirst = issues[0]!;
      reopenFirst.state = "open";
      faux.setResponses([fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, eventIds: ["sentry-c", "sentry-d-2"] }), { stopReason: "toolUse" }), fauxAssistantMessage("Noted.")]);
      await (await root.submit({ type: "input", content: "C and D again." }, context)).wait(context);
      const written = issues[0]!.comments.filter((c) => c.body.includes("seen again")).at(-1)!;
      expect(incidentKeys(written.body)).toEqual(["sentry:c"]);
      // リポジトリを名指さない障害は、別の製品に開いた Issue があればそこに書き足し、同じ障害の Issue を二つ開かない。
      faux.setResponses([fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, repo: "acme/web", title: "Web search fails", eventIds: ["sentry-d"] }), { stopReason: "toolUse" }), fauxAssistantMessage("Noted.")]);
      await (await root.submit({ type: "input", content: "D again, from the web store." }, context)).wait(context);
      expect(github.issues("acme/web").filter((i) => i.title === "Web search fails")).toHaveLength(0);
      // 別の製品に開いた Issue がある障害を、リポジトリを名指す alert と混ぜても、新しい Issue にはその障害の鍵を書かない。
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, repo: "acme/web", title: "Web X fails", eventIds: ["sentry-x"] }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, repo: "acme/shop", title: "Shop alert", eventIds: ["alert-s2", "sentry-x-2"] }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Filed."),
      ]);
      await (await root.submit({ type: "input", content: "X and an alert." }, context)).wait(context);
      const shopAlert = github.issues("acme/shop").find((i) => i.title === "Shop alert")!;
      expect(incidentKeys(shopAlert.body)).toEqual(["github-dependabot:acme/shop#9"]);
      // 結び付いた唯一の Issue が閉じたあとに同じ障害がまた届けば、新しい Issue を一つ立て、同じ組を試し直しても一つのまま。
      github.issues("acme/web").find((i) => i.title === "Web X fails")!.state = "closed";
      const again = () => fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, repo: "acme/web", title: "Web X fails again", eventIds: ["sentry-x-2"] }), { stopReason: "toolUse" });
      faux.setResponses([again(), again(), fauxAssistantMessage("Filed.")]);
      await (await root.submit({ type: "input", content: "X is back." }, context)).wait(context);
      expect(github.issues("acme/web").filter((i) => i.title === "Web X fails again")).toHaveLength(1);
      // 本番の alarm は、公開のリポジトリには立てない。
      github.setVisibility("acme/web", "public");
      faux.setResponses([fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, repo: "acme/web", title: "Public alarm", eventIds: ["alarm-pub"] }), { stopReason: "toolUse" }), fauxAssistantMessage("Tried.")]);
      await (await root.submit({ type: "input", content: "The alarm fires." }, context)).wait(context);
      expect(github.issues("acme/web").some((i) => i.title === "Public alarm")).toBe(false);
      expect(JSON.stringify((await root.entries({ order: "ascending" }, 4000, undefined, context)).items)).toContain("acme/web is not a private repository");
      github.setVisibility("acme/web", "private");
      // 題と要約の個人情報と秘密は伏せてから書き、伏せても秘密に見えるものが残れば立てない。
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, title: "Login fails for alice@example.com", summary: "From 2001:db8::1 with token=abc123 and Cookie: sid=s3cr3t", eventIds: ["sentry-pii"] }), { stopReason: "toolUse" }),
        fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, title: "Leaked key", summary: "The log printed Zx9Qk3PmT7vR2wLb8NcY4hJd6FgS1aKeUo5iXyBn0Mq", eventIds: ["sentry-pii"] }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Filed."),
      ]);
      await (await root.submit({ type: "input", content: "Login fails." }, context)).wait(context);
      const pii = github.issues("acme/shop").find((i) => incidentKeys(i.body).includes("sentry:pii"))!;
      expect(pii.title).toBe("Login fails for [email]");
      for (const leaked of ["alice@example.com", "2001:db8::1", "abc123", "s3cr3t"]) expect(`${pii.title}\n${pii.body}`).not.toContain(leaked);
      expect(github.issues("acme/shop").some((i) => i.title === "Leaked key")).toBe(false);
      expect(JSON.stringify(github.issues("acme/shop"))).not.toContain("Zx9Qk3PmT7vR2wLb8NcY4hJd6FgS1aKeUo5iXyBn0Mq");
      // Issue を立てたあとに結び付ける前で途切れても、同じ障害を別のイベントで呼び直せば、障害の鍵と日の印で同じ Issue を見つけ、
      // 二つ目を立てない。途切れた回の Issue は、印だけを持って先に立っている。
      const day = new Date().toISOString().slice(0, 10);
      const app = new GitHubClient({ baseUrl: base, token: () => Promise.resolve("ghs_triage") });
      const orphan = await app.createIssue("acme/shop", { title: "Crash", body: `Crash.\n\n<!-- formica:once:incident:sentry:crash:${day} -->` });
      faux.setResponses([fauxAssistantMessage(fauxToolCall("open_incident_issue", { ...incident, title: "Crash", eventIds: ["sentry-crash-2"] }), { stopReason: "toolUse" }), fauxAssistantMessage("Filed.")]);
      await (await root.submit({ type: "input", content: "It crashes." }, context)).wait(context);
      expect(github.issues("acme/shop").filter((i) => i.title === "Crash").map((i) => i.number)).toEqual([orphan.number]);
    } finally {
      await opened.harness.close(context);
      await router.close(context);
    }
  });
});

describe("triage and Slack threads", () => {
  it("opens one issue per request in a thread, so a later request in the same thread is not answered with the first, closed issue", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const faux = fauxProvider({ provider: "faux-triage-thread" });
    const models = createModels();
    models.setProvider(faux.provider);
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 1000 });
    const at = "2026-11-26T00:00:00Z";
    const mention = (id: string) => ({ id, source: "slack", type: "slack.app_mention", occurredAt: at, actor: { kind: "person", slack: "U0ALICE" }, refs: { channel: "C1", thread: "100.1" } });
    const known = new Map([["slack-x", mention("slack-x")], ["slack-y", mention("slack-y")]]);
    const store = { put: () => Promise.resolve(), get: (id: string) => Promise.resolve(known.get(id)), record: () => Promise.resolve(), since: () => Promise.resolve([]), expect: () => Promise.resolve(), find: () => Promise.resolve(undefined) };
    const deps: RoleDeps = {
      models,
      model: { provider: "faux-triage-thread", modelId: faux.getModel().id },
      rules: () => exampleRules,
      policy: () => policy,
      objects: new MemoryObjectStore(),
      fixed: new DirectoryObjectStore(fileURLToPath(new URL("../../../fixed-layer/examples/", import.meta.url))),
      router,
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) } as never,
      events: store as never,
      identity: { login: "formica-triage[bot]", github: new GitHubClient({ baseUrl: base, token: () => Promise.resolve("ghs_triage") }), git: { baseUrl: base, token: () => Promise.resolve("ghs_triage") } },
    };
    const directory = { create: () => Promise.resolve(), send: () => Promise.resolve() } as never;
    const services = { sessionId: "triage-threads", directory };
    const opened = await triageRole(deps).open({ sessionId: "triage-threads", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
    const root = await opened.harness.root(context);
    const before = github.issues("acme/shop").length;
    try {
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("open_issue_from_thread", { repo: "acme/shop", kind: "feature", title: "Fix X", summary: "Alice asked to fix X.", eventId: "slack-x" }), { stopReason: "toolUse" }),
        // 同じ頼みで試し直しても、Issue は一つのまま。
        fauxAssistantMessage(fauxToolCall("open_issue_from_thread", { repo: "acme/shop", kind: "feature", title: "Fix X", summary: "Alice asked to fix X.", eventId: "slack-x" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Filed."),
      ]);
      await (await root.submit({ type: "input", content: "Alice asked in Slack." }, context)).wait(context);
      const first = github.issues("acme/shop").slice(before);
      expect(first).toHaveLength(1);
      first[0]!.state = "closed";
      // 同じスレッドのあとの頼みは、新しい Issue にする。
      faux.setResponses([
        fauxAssistantMessage(fauxToolCall("open_issue_from_thread", { repo: "acme/shop", kind: "feature", title: "Also Y", summary: "Alice now asks for Y.", eventId: "slack-y" }), { stopReason: "toolUse" }),
        fauxAssistantMessage("Filed."),
      ]);
      await (await root.submit({ type: "input", content: "Alice asked again in the same thread." }, context)).wait(context);
      const issues = github.issues("acme/shop").slice(before);
      expect(issues.map((i) => i.title)).toEqual(["Fix X", "Also Y"]);
    } finally {
      await opened.harness.close(context);
      await router.close(context);
    }
  });
});
