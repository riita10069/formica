import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { MemoryStorage, type Task } from "@earendil-works/pi-durable";
import { Connector, GitHubClient, startWebhookServer } from "@formica/connectors";
import {
  MemoryBus,
  MemoryObjectStore,
  type CorrelationStore,
  type EventStore,
  type MailboxMessage,
  type ReactionStore,
  type SessionDirectory,
} from "@formica/core";
import { MockGitHub } from "@formica/mocks";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider, SandboxRouter, snapshotWorktree } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { sh } from "../src/checks.ts";
import { Inbox } from "../src/inbox.ts";
import { createRemoteReplyTask, type RemoteReply, type RemoteReplyInput } from "../src/remote.ts";
import { ciConclusion, ciPassedKey, commentOnce, commentTargets, mergeRefusal, openIssueOnce, publishMark, publisherRole, publishMerges, stoppedFor } from "../src/roles/publisher.ts";
import { CiFinished } from "../src/signals.ts";
import type { OpenedSession } from "../src/worker.ts";

const port = (server: Server) => (server.address() as { port: number }).port;

describe("the stop switch in the publisher", () => {
  it("stops product work with the Inner Loop's switch and formica's own repository with the Harness Improvement Loop's", () => {
    const stop = (s: Partial<typeof exampleRules.stop>) => ({ ...exampleRules, stop: { all: false, inner: false, outer: false, meta: false, ...s } });
    expect(stoppedFor(stop({}), "acme/shop", "acme/formica")).toBeUndefined();
    expect(stoppedFor(stop({ inner: true }), "acme/shop", "acme/formica")).toContain("Inner");
    expect(stoppedFor(stop({ inner: true }), "acme/formica", "acme/formica")).toBeUndefined();
    expect(stoppedFor(stop({ meta: true }), "acme/formica", "acme/formica")).toContain("Harness Improvement");
    expect(stoppedFor(stop({ all: true }), "acme/shop", "acme/formica")).toBeDefined();
  });
});

describe("writing to GitHub again after a crash", () => {
  it("finds the comment or issue the App already wrote for the task instead of writing a second one", async () => {
    const comments: { id: number; body: string; login: string }[] = [];
    const issues: { number: number; body: string; user: { login: string } }[] = [];
    const github = {
      issueComments: () => Promise.resolve(comments.map((c) => ({ ...c, edited: false }))),
      createIssueComment: (_r: string, _i: number, body: string) => (comments.push({ id: comments.length + 1, body, login: "formica[bot]" }), Promise.resolve({ id: comments.length })),
      recentIssues: () => Promise.resolve([...issues].reverse()),
      createIssue: (_r: string, issue: { body: string }) => (issues.push({ number: issues.length + 1, body: issue.body, user: { login: "formica[bot]" } }), Promise.resolve({ number: issues.length, html_url: "" })),
    };
    const mark = publishMark("publisher", 7);
    // 人やほかの App が印を真似て書いても、formica の App のコメントとは数えない。
    comments.push({ id: 98, body: `copied ${mark}`, login: "alice" }, { id: 99, body: `echoed ${mark}`, login: "github-actions[bot]" });
    issues.push({ number: 1, body: `echoed ${mark}`, user: { login: "github-actions[bot]" } });
    await commentOnce(github, "acme/shop", 1, "done", mark, "formica[bot]");
    await commentOnce(github, "acme/shop", 1, "done", mark, "formica[bot]");
    expect(comments.filter((c) => c.login === "formica[bot]")).toHaveLength(1);
    const first = await openIssueOnce(github, "acme/shop", { title: "t", body: "b" }, mark, "formica[bot]");
    const again = await openIssueOnce(github, "acme/shop", { title: "t", body: "b" }, mark, "formica[bot]");
    expect([first.number, again.number, issues.length]).toEqual([2, 2, 2]);
  });
});

describe("merging after a publish", () => {
  it("never merges formica's own repository on its own, only product repositories", () => {
    expect(publishMerges({ repo: "acme/shop" }, "acme/formica")).toBe(true);
    expect(publishMerges({ repo: "acme/shop", merge: false }, "acme/formica")).toBe(false);
    expect(publishMerges({ repo: "acme/formica" }, "acme/formica")).toBe(false);
  });
});

describe("the CI result of a commit", () => {
  it("waits for every suite of the CI apps and passes only when all of them pass", async () => {
    const suites = (...list: [string, string, string | null][]) => ({
      checkSuites: () => Promise.resolve({ check_suites: list.map(([slug, status, conclusion]) => ({ app: { slug }, status, conclusion })) }),
    });
    const apps = ["github-actions"];
    // workflow ごとの suite の一つが通っただけでは決めない。
    expect(await ciConclusion(suites(["github-actions", "completed", "success"], ["github-actions", "in_progress", null]), "r", "s", apps)).toBe("pending");
    expect(await ciConclusion(suites(["github-actions", "completed", "success"], ["github-actions", "completed", "failure"]), "r", "s", apps)).toBe("failure");
    expect(await ciConclusion(suites(["github-actions", "completed", "success"], ["github-actions", "completed", "skipped"], ["github-actions", "completed", "neutral"]), "r", "s", apps)).toBe("success");
    // CI と決めていない App の suite は数えない。CI の suite がまだ一つも無ければ待つ。
    expect(await ciConclusion(suites(["some-bot", "completed", "success"]), "r", "s", apps)).toBe("pending");
    expect(await ciConclusion(suites(["github-actions", "completed", "success"], ["some-bot", "completed", "failure"]), "r", "s", apps)).toBe("success");
  });
});

describe("merging a Meta change", () => {
  it("needs the fixed scorer's decision to adopt exactly that commit", async () => {
    const objects = new MemoryObjectStore();
    const sha = "a".repeat(40);
    const key = "evaluations/scores/meta-1-new/decision.json";
    expect(await mergeRefusal(objects, key, sha, [])).toBe("the scorer has not decided");
    await objects.put(key, JSON.stringify({ sha, allow: false, reasons: ["x"] }));
    expect(await mergeRefusal(objects, key, sha, [])).toBe("the scorer did not adopt the change");
    await objects.put(key, JSON.stringify({ sha: "b".repeat(40), allow: true, reasons: [] }));
    expect(await mergeRefusal(objects, key, sha, [])).toContain("not");
    await objects.put(key, JSON.stringify({ sha, allow: true, reasons: [] }));
    expect(await mergeRefusal(objects, key, sha, [])).toBeUndefined();
    // 土台をずらして数えさせた path に無いファイルを PR が変えていれば、merge しない。
    await objects.put(key, JSON.stringify({ sha, allow: true, reasons: [], paths: ["packages/harness/src/roles/builder.ts"] }));
    expect(await mergeRefusal(objects, key, sha, ["packages/harness/src/roles/builder.ts"])).toBeUndefined();
    expect(await mergeRefusal(objects, key, sha, ["packages/harness/src/roles/builder.ts", "terraform/iam.tf"])).toContain("terraform/iam.tf");
    await objects.put("evaluations/runs/meta-1-new/decision.json", JSON.stringify({ sha, allow: true }));
    expect(await mergeRefusal(objects, "evaluations/runs/meta-1-new/decision.json", sha, [])).toContain("is not where");
  });
});

describe("publisher", () => {
  it("pushes the bundle, opens a pull request, waits for CI through the inbox, merges, and replies", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const objects = new MemoryObjectStore();
    const bus = new MemoryBus();
    const correlations = new Map<string, { sessionId: string; taskId: number; signalKey: string }>();
    const stores = {
      put: () => Promise.resolve(),
      get: () => Promise.resolve(undefined),
      record: () => Promise.resolve(),
      since: () => Promise.resolve([]),
      expect: (k: string, t: { sessionId: string; taskId: number; signalKey: string }) => (correlations.set(k, t), Promise.resolve()),
      find: (k: string) => Promise.resolve(correlations.get(k)),
    } as EventStore & CorrelationStore & ReactionStore;
    const replies: RemoteReply[] = [];
    let opened: OpenedSession | undefined;
    const directory = {
      send: async (_id: string, sessionId: string, message: MailboxMessage) => {
        if (sessionId === "pm" && message.kind === "signal") replies.push(message.value as RemoteReply);
        // CI の結果は publisher の session に届く。worker の代わりに Harness へ渡す。
        if (sessionId === "publisher-1" && message.kind === "signal") {
          await opened!.harness.signal(message.taskId as never, CiFinished, message.key, message.value as never, context);
        }
      },
    } as unknown as SessionDirectory;

    // mock-github の webhook は、クラスタの中の受け口と同じ connector に届く。
    const connector = new Connector({ bus, objects, rules: { selfGitHub: ["formica[bot]"], selfSlack: [], dropTypes: [] } });
    const hook = await startWebhookServer({ connector, secrets: { get: () => Promise.resolve("whsec") } }, { port: 0 });
    const github = new MockGitHub({
      token: "ghs_app",
      adminToken: "admin",
      webhookSecret: "whsec",
      appLogin: "formica[bot]",
      ciDelayMs: 20,
      webhookUrl: `http://127.0.0.1:${port(hook)}/webhooks/github`,
    });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const gh = await github.listen(0);
    const base = `http://127.0.0.1:${port(gh)}`;
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    try {
      // builder が作った作業ツリーの bundle の代わり。
      const { env } = await router.heavy("builder");
      await sh(env, `git clone -q http://x-access-token:ghs_app@127.0.0.1:${port(gh)}/acme/shop.git . && echo search > search.txt && git add . && git -c user.name=f -c user.email=f@x commit -qm search`, context);
      const work = await snapshotWorktree(env, objects, { workdir: env.cwd, prefix: "bundles/builder" }, context);

      const role = publisherRole({
        models: createModels(),
        model: { provider: "none", modelId: "none" },
        rules: () => exampleRules,
        policy: () => policy,
        objects,
        router,
        configs: { active: () => Promise.resolve(undefined) } as never,
        events: stores,
        github: new GitHubClient({ baseUrl: base, token: () => Promise.resolve("ghs_app") }),
        git: { baseUrl: base, token: () => Promise.resolve("ghs_app") },
        sessions: { pm: "pm", triage: "triage", publisher: "publisher-1" },
        formicaRepo: "acme/formica",
      });
      const services = { sessionId: "publisher-1", directory };
      opened = await role.open(
        { sessionId: "publisher-1", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined },
        context,
      );
      opened.harness.resume();
      const input: RemoteReplyInput = {
        conversationId: await opened.conversationFor(context),
        requestId: "publish-1",
        content: "publish",
        replyTo: { sessionId: "pm", taskId: 1, key: "publish" },
        entry: {
          kind: "formica.request",
          data: { op: "publish", repo: "acme/shop", bundleKey: work.bundleKey, sha: work.sha, branch: "formica/search", title: "Add search", body: "Adds search.", issue: 1 },
        },
      };
      const own = opened.requestTask!(input)!;
      const taskId = await opened.harness.commit(
        (tx) => tx.createTask(own.task as Task<unknown, { phase: string }, unknown, object>, own.input, { ownership: { kind: "conversation" }, conversationId: input.conversationId as never }),
        context,
      );
      const inbox = new Inbox({ bus, objects, directory, events: stores, reactions: stores, correlations: stores, policy: () => policy, triageSessionId: "triage", ciApps: () => ["github-actions"] });
      for (let i = 0; i < 200 && replies.length === 0; i++) {
        await inbox.pump(10, 20);
      }
      await opened.harness.waitForTask(taskId, context);
      expect(replies[0]).toMatchObject({ status: "done", result: { pr: 1, ci: "success", merged: true } });
      expect(github.fileOnBranch("acme/shop", "main", "search.txt")).toBe("search");
      expect(github.recorded.map((r) => r.action)).toEqual(["pull_request.create", "pull_request.merge"]);
      // merge を頼まれても、CI が通った記録の無い commit は merge しない。
      expect(await stores.find(ciPassedKey("acme/shop", "0".repeat(40)))).toBeUndefined();
      // コメントしてよいのは、自分が作った PR と、その PR が閉じようとした元の Issue だけ。
      expect(await commentTargets(stores, "acme/shop", 1)).toEqual({ ownPullRequest: true, originIssue: true });
      const elsewhere = await commentTargets(stores, "acme/shop", 99);
      expect(elsewhere).toEqual({ ownPullRequest: false, originIssue: false });
      expect(policy.authorizeOutput({ role: "publisher", action: "github_comment", repo: "acme/shop", ...elsewhere }).allowed).toBe(false);
    } finally {
      await opened?.harness.close(context);
      await router.close(context);
      await github.close();
      hook.close();
    }
  });
});
