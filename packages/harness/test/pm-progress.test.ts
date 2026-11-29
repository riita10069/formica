import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { GitHubClient } from "@formica/connectors";
import { MemoryObjectStore, type SessionDirectory } from "@formica/core";
import { MockGitHub } from "@formica/mocks";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { createRemoteReplyTask } from "../src/remote.ts";
import { runsKey } from "../src/roles/builder-doc.ts";
import { pmRole, staleAfterMs } from "../src/roles/pm.ts";
import { FakeClock } from "./clock.ts";

const HOUR = 60 * 60 * 1000;

describe("PM の check_progress", { timeout: 30_000 }, () => {
  it("は、builder の作業が決まった時間動かない Issue から担当を外し、そのことを Issue に書く", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", apps: { ghs_pm: "formica-pm[bot]", ghs_builder: "formica-builder[bot]", ghs_judge: "formica-judge[bot]" } });
    const seed = mkdtempSync(join(tmpdir(), "formica-seed-"));
    mkdirSync(join(seed, "src"));
    writeFileSync(join(seed, "src/a.txt"), "a\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const as = (token: string) => new GitHubClient({ baseUrl: url, token: () => Promise.resolve(token) });
    const stuck = await github.openIssue("acme/shop", { title: "Search", body: "Find products.", user: "alice" });
    await as("ghs_builder").holdIssue("acme/shop", stuck, "formica:held");
    const clock = new FakeClock(Date.UTC(2026, 10, 26, 12));
    const faux = fauxProvider({ provider: "faux-pm-progress" });
    const check = () => [
      fauxAssistantMessage(fauxToolCall("check_progress", { repo: "acme/shop", number: stuck }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Checked."),
    ];
    const models = createModels();
    models.setProvider(faux.provider);
    const services = { sessionId: "pm", directory: { create: () => Promise.resolve(), send: () => Promise.resolve() } as unknown as SessionDirectory };
    const objects = new MemoryObjectStore();
    const role = pmRole({
      models,
      model: { provider: "faux-pm-progress", modelId: faux.getModel().id },
      rules: () => exampleRules,
      policy: () => policy,
      objects,
      router: new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 }),
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) },
      identity: { login: "formica-pm[bot]", github: as("ghs_pm"), git: { baseUrl: url, token: () => Promise.resolve("ghs_pm") } },
      colleagues: { pm: "formica-pm[bot]", builder: "formica-builder[bot]", judge: "formica-judge[bot]" },
      now: clock.now,
      setTimer: clock.setTimer,
    } as never);
    const opened = await role.open({ sessionId: "pm", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
    try {
      const root = await opened.harness.root(context);
      faux.setResponses(check());
      await (await root.submit({ type: "input", content: "Patrol." }, context)).wait(context);
      // 固定層の run の上限だけ机の期限いっぱいに回る間は、PR がまだ無くても外さない。builder が書ける記録は見ない。
      await objects.put(runsKey("builder", "acme/shop", stuck, 3), "2");
      const stale = staleAfterMs(exampleRules);
      expect(stale).toBe(exampleRules.budgets.task.maxBuilderRuns * 6 * HOUR);
      clock.advance(stale - HOUR);
      faux.setResponses(check());
      await (await root.submit({ type: "input", content: "Patrol." }, context)).wait(context);
      const held = (n: number) => (github.issues("acme/shop").find((i) => i.number === n)?.labels ?? []).some((l) => l.name === "formica:held");
      expect(held(stuck)).toBe(true);
      // builder の記録が動いても、PR の head が動かなければ外す。
      await objects.put(runsKey("builder", "acme/shop", stuck, 3), "5");
      clock.advance(2 * HOUR);
      faux.setResponses(check());
      await (await root.submit({ type: "input", content: "Patrol again." }, context)).wait(context);
      expect(held(stuck)).toBe(false);
      expect(github.issues("acme/shop").find((i) => i.number === stuck)?.comments.map((c) => c.body).join("\n")).toContain(`did not move for ${stale / HOUR} hours`);
    } finally {
      await opened.harness.close(context);
      await github.close();
    }
  });

  it("は、judge が人に回した PR を待った時間を、人が変更を求めたあとに止まった時間として数えない", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const head = "a".repeat(40);
    const reviews: { user: { login: string }; state: string; commit_id: string; body: string }[] = [];
    const removed: string[] = [];
    const github = {
      getIssue: () => Promise.resolve({ number: 5, state: "open", labels: [{ name: "formica:held" }] }),
      labelers: () => Promise.resolve({ "formica:held": "formica-builder[bot]" }),
      listPullRequests: () => Promise.resolve([{ number: 9, head: { sha: head, ref: "formica/issue-5" }, user: { login: "formica-builder[bot]" } }]),
      listReviews: () => Promise.resolve(reviews),
      issueComments: () => Promise.resolve([]),
      createIssueComment: () => Promise.resolve(),
      releaseIssue: (_r: string, _n: number, label: string) => (removed.push(label), Promise.resolve()),
    };
    const clock = new FakeClock(Date.UTC(2026, 10, 26, 12));
    const faux = fauxProvider({ provider: "faux-pm-human" });
    const check = () => [fauxAssistantMessage(fauxToolCall("check_progress", { repo: "acme/shop", number: 5 }), { stopReason: "toolUse" }), fauxAssistantMessage("Checked.")];
    const models = createModels();
    models.setProvider(faux.provider);
    const services = { sessionId: "pm", directory: { create: () => Promise.resolve(), send: () => Promise.resolve() } as unknown as SessionDirectory };
    const role = pmRole({
      models,
      model: { provider: "faux-pm-human", modelId: faux.getModel().id },
      rules: () => exampleRules,
      policy: () => policy,
      objects: new MemoryObjectStore(),
      router: new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 }),
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) },
      identity: { login: "formica-pm[bot]", github, git: { baseUrl: "http://127.0.0.1:1", token: () => Promise.resolve("ghs_pm") } },
      colleagues: { pm: "formica-pm[bot]", builder: "formica-builder[bot]", judge: "formica-judge[bot]" },
      now: clock.now,
      setTimer: clock.setTimer,
    } as never);
    const opened = await role.open({ sessionId: "pm", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
    try {
      const root = await opened.harness.root(context);
      const patrol = async () => {
        faux.setResponses(check());
        await (await root.submit({ type: "input", content: "Patrol." }, context)).wait(context);
      };
      // PM が head を覚えたあとで、judge がその head を人の Code Owner に回す。
      await patrol();
      reviews.push({ user: { login: "formica-judge[bot]" }, state: "COMMENTED", commit_id: head, body: "<!-- formica:needs-human -->\nA Code Owner should look." });
      // 人の Code Owner が三日かけて答え、変更を求める。
      clock.advance(72 * HOUR);
      await patrol();
      // 人は見回りの直前ではなく、前の見回りから少しあとに答える。次の見回りまでの間も、待った時間として数えない。
      clock.advance(staleAfterMs(exampleRules) - HOUR);
      await patrol();
      reviews.push({ user: { login: "alice" }, state: "CHANGES_REQUESTED", commit_id: head, body: "Rename the column." });
      clock.advance(2 * HOUR);
      await patrol();
      expect(removed).toEqual([]);
      clock.advance(staleAfterMs(exampleRules) - HOUR);
      await patrol();
      expect(removed).toEqual([]);
      // 答えのあと builder が動かないまま決まった時間が過ぎれば、外す。
      clock.advance(staleAfterMs(exampleRules) + HOUR);
      await patrol();
      expect(removed).toEqual(["formica:held"]);
    } finally {
      await opened.harness.close(context);
    }
  });

  it("は、QA が scenario を書いたあとは、低い確信度の plan のあとでも spec を書き直させない", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", apps: { ghs_pm: "formica-pm[bot]" } });
    const seed = mkdtempSync(join(tmpdir(), "formica-seed-"));
    writeFileSync(join(seed, "a.txt"), "a\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const issue = await github.openIssue("acme/shop", { title: "Search", body: "Find products.", user: "alice" });
    await github.label("acme/shop", issue, "formica:triaged", "formica-triage[bot]");
    await github.label("acme/shop", issue, "formica:scenarios", "formica-qa[bot]");
    await github.label("acme/shop", issue, "formica:low-confidence", "formica-planner[bot]");
    const faux = fauxProvider({ provider: "faux-pm-frozen" });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write_spec", { repo: "acme/shop", number: issue, title: "Search", userStories: ["a"], requirements: ["b"], successCriteria: ["c"] }), { stopReason: "toolUse" }),
      fauxAssistantMessage("Done."),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const services = { sessionId: "pm", directory: { create: () => Promise.resolve(), send: () => Promise.resolve() } as unknown as SessionDirectory };
    const role = pmRole({
      models,
      model: { provider: "faux-pm-frozen", modelId: faux.getModel().id },
      rules: () => exampleRules,
      policy: () => policy,
      objects: new MemoryObjectStore(),
      router: new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 }),
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) },
      identity: { login: "formica-pm[bot]", github: new GitHubClient({ baseUrl: url, token: () => Promise.resolve("ghs_pm") }), git: { baseUrl: url, token: () => Promise.resolve("ghs_pm") } },
      colleagues: { pm: "formica-pm[bot]", triage: "formica-triage[bot]", planner: "formica-planner[bot]", qa: "formica-qa[bot]" },
    } as never);
    const opened = await role.open({ sessionId: "pm", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
    try {
      const root = await opened.harness.root(context);
      await (await root.submit({ type: "input", content: "Clarify the spec." }, context)).wait(context);
      const { items } = await root.entries({ order: "ascending" }, 500, undefined, context);
      expect(JSON.stringify(items)).toContain("QA already wrote the holdout scenarios");
      expect(github.issues("acme/shop").find((i) => i.number === issue)?.comments.some((c) => c.body.startsWith("<!-- formica:spec -->"))).toBe(false);
    } finally {
      await opened.harness.close(context);
      await github.close();
    }
  });

  it("は、同じ branch から協力者が開いた PR の head が動いても、builder が進んだとは数えない", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    let head = "a".repeat(40);
    const removed: string[] = [];
    const github = {
      getIssue: () => Promise.resolve({ number: 5, state: "open", labels: [{ name: "formica:held" }] }),
      labelers: () => Promise.resolve({ "formica:held": "formica-builder[bot]" }),
      // builder の PR は閉じられ、書き込める協力者が同じ branch から開いた PR だけが残っている。
      listPullRequests: () => Promise.resolve([{ number: 11, head: { sha: head, ref: "formica/issue-5" }, user: { login: "mallory" } }]),
      listReviews: () => Promise.resolve([]),
      issueComments: () => Promise.resolve([]),
      createIssueComment: () => Promise.resolve(),
      releaseIssue: (_r: string, _n: number, label: string) => (removed.push(label), Promise.resolve()),
    };
    const clock = new FakeClock(Date.UTC(2026, 10, 26, 12));
    const faux = fauxProvider({ provider: "faux-pm-foreign" });
    const check = () => [fauxAssistantMessage(fauxToolCall("check_progress", { repo: "acme/shop", number: 5 }), { stopReason: "toolUse" }), fauxAssistantMessage("Checked.")];
    const models = createModels();
    models.setProvider(faux.provider);
    const services = { sessionId: "pm", directory: { create: () => Promise.resolve(), send: () => Promise.resolve() } as unknown as SessionDirectory };
    const role = pmRole({
      models,
      model: { provider: "faux-pm-foreign", modelId: faux.getModel().id },
      rules: () => exampleRules,
      policy: () => policy,
      objects: new MemoryObjectStore(),
      router: new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 }),
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) },
      identity: { login: "formica-pm[bot]", github, git: { baseUrl: "http://127.0.0.1:1", token: () => Promise.resolve("ghs_pm") } },
      colleagues: { pm: "formica-pm[bot]", builder: "formica-builder[bot]", judge: "formica-judge[bot]" },
      now: clock.now,
      setTimer: clock.setTimer,
    } as never);
    const opened = await role.open({ sessionId: "pm", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
    try {
      const root = await opened.harness.root(context);
      const patrol = async () => {
        faux.setResponses(check());
        await (await root.submit({ type: "input", content: "Patrol." }, context)).wait(context);
      };
      await patrol();
      // 協力者が自分の PR に commit を積む。builder の PR は無いままなので、builder は止まっている。
      clock.advance(staleAfterMs(exampleRules) + HOUR);
      head = "b".repeat(40);
      await patrol();
      expect(removed).toEqual(["formica:held"]);
    } finally {
      await opened.harness.close(context);
    }
  });

  it("は、builder が push の印を残さずに head を動かしても、進んだとは数えない", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    let head = "a".repeat(40);
    let marks = 0;
    const removed: string[] = [];
    const github = {
      getIssue: () => Promise.resolve({ number: 5, state: "open", labels: [{ name: "formica:held" }] }),
      labelers: () => Promise.resolve({ "formica:held": "formica-builder[bot]" }),
      // builder の App が出した PR。head は動くが、push の印のコメントは無い。印が無ければ judge に採点を頼まない。
      listPullRequests: () => Promise.resolve([{ number: 11, head: { sha: head, ref: "formica/issue-5" }, user: { login: "formica-builder[bot]" } }]),
      listReviews: () => Promise.resolve([]),
      // head と合わない push の印を、見回りのたびに書き足す。
      issueComments: () => Promise.resolve([{ login: "formica-builder[bot]", body: `<!-- formica:pushed -->\nPushed ${"f".repeat(39)}${(marks++).toString(16)}.`, edited: false }]),
      createIssueComment: () => Promise.resolve(),
      releaseIssue: (_r: string, _n: number, label: string) => (removed.push(label), Promise.resolve()),
    };
    const clock = new FakeClock(Date.UTC(2026, 10, 26, 12));
    const faux = fauxProvider({ provider: "faux-pm-unmarked" });
    const check = () => [fauxAssistantMessage(fauxToolCall("check_progress", { repo: "acme/shop", number: 5 }), { stopReason: "toolUse" }), fauxAssistantMessage("Checked.")];
    const models = createModels();
    models.setProvider(faux.provider);
    const services = { sessionId: "pm", directory: { create: () => Promise.resolve(), send: () => Promise.resolve() } as unknown as SessionDirectory };
    const role = pmRole({
      models,
      model: { provider: "faux-pm-unmarked", modelId: faux.getModel().id },
      rules: () => exampleRules,
      policy: () => policy,
      objects: new MemoryObjectStore(),
      router: new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 }),
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) },
      identity: { login: "formica-pm[bot]", github, git: { baseUrl: "http://127.0.0.1:1", token: () => Promise.resolve("ghs_pm") } },
      colleagues: { pm: "formica-pm[bot]", builder: "formica-builder[bot]", judge: "formica-judge[bot]" },
      now: clock.now,
      setTimer: clock.setTimer,
    } as never);
    const opened = await role.open({ sessionId: "pm", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
    try {
      const root = await opened.harness.root(context);
      const patrol = async () => {
        faux.setResponses(check());
        await (await root.submit({ type: "input", content: "Patrol." }, context)).wait(context);
      };
      await patrol();
      // builder が印を残さずに commit を push する。採点を頼んでいないので、進みとは数えない。
      clock.advance(staleAfterMs(exampleRules) + HOUR);
      head = "b".repeat(40);
      await patrol();
      expect(removed).toEqual(["formica:held"]);
    } finally {
      await opened.harness.close(context);
    }
  });
});
