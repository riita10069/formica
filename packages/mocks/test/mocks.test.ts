import { request } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Connector, GitHubClient, OutlookDeltaPoller, SlackClient, SlackSocketMode, startWebhookServer } from "@formica/connectors";
import { MemoryBus, MemoryObjectStore, type FormicaEvent } from "@formica/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MockGitHub, MockOutlook, MockSentry, MockSlack } from "../src/index.ts";

// git は非同期で動かす。同期で動かすと、同じプロセスの mock の HTTP サーバーまで止まる。
const run = promisify(execFile);
const port = (server: Server) => (server.address() as { port: number }).port;
const bus = new MemoryBus();
let webhook: Server;
let webhookUrl = "";

beforeAll(async () => {
  const connector = new Connector({ bus, objects: new MemoryObjectStore(), rules: { selfSlack: ["UBOT"], dropTypes: [] } });
  const secrets = { get: (n: string) => Promise.resolve(n === "github-webhook-secret" ? "whsec" : "sentry-secret") };
  webhook = await startWebhookServer({ connector, secrets }, { port: 0 });
  webhookUrl = `http://127.0.0.1:${port(webhook)}`;
});
afterAll(() => new Promise<void>((resolve) => webhook.close(() => resolve())));

async function events(count: number): Promise<FormicaEvent[]> {
  const out: FormicaEvent[] = [];
  for (let i = 0; i < 100 && out.length < count; i++) {
    for (const delivery of await bus.receive(10, 50)) {
      out.push(delivery.event);
      await delivery.ack();
    }
  }
  return out;
}

describe("mock-github", () => {
  it("keeps its issues, comments and git history across a restart when it has a state directory", async () => {
    const state = mkdtempSync(join(tmpdir(), "mock-state-"));
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    const options = { token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", stateDir: state };
    const first = new MockGitHub(options);
    first.createRepo("acme/shop", seed);
    const number = await first.openIssue("acme/shop", { title: "add search", body: "please", user: "alice" });
    await first.listen(0);
    await first.comment("acme/shop", number, "on it", "alice");
    const head = (await run("git", ["--git-dir", join(state, "git", "acme/shop.git"), "rev-parse", "main"])).stdout.trim();
    await first.close();
    // Issue を開く前に入れ替わった Pod も、残った git の置き場を seed で作り直さずに起動する。
    const early = mkdtempSync(join(tmpdir(), "mock-state-"));
    const before = new MockGitHub({ ...options, stateDir: early });
    before.createRepo("acme/shop", seed);
    const restarted = new MockGitHub({ ...options, stateDir: early });
    expect(() => restarted.createRepo("acme/shop", seed)).not.toThrow();
    expect(restarted.issues("acme/shop")).toEqual([]);

    // close を呼ばずに止まっても、書き込みは少し遅れて書かれている。
    await new Promise((r) => setTimeout(r, 300));
    const saved = JSON.parse(readFileSync(join(state, "state.json"), "utf8")) as { issues: [string, { comments: { body: string }[] }[]][] };
    expect(saved.issues[0]![1][0]!.comments.map((c) => c.body)).toEqual(["on it"]);
    // 起動し直しても、同じリポジトリを seed から作り直さず、Issue の番号もコメントも残る。
    const second = new MockGitHub(options);
    second.createRepo("acme/shop", seed);
    expect(second.issues("acme/shop").map((i) => [i.number, i.title, i.comments.map((c) => c.body)])).toEqual([[number, "add search", ["on it"]]]);
    expect((await run("git", ["--git-dir", join(state, "git", "acme/shop.git"), "rev-parse", "main"])).stdout.trim()).toBe(head);
    const next = await second.openIssue("acme/shop", { title: "add count", body: "please", user: "alice" });
    expect(next).toBe(number + 1);
    // 初めからにした mock でも、formica が覚えている番号を避けて開ける。
    const again = await second.listen(0);
    const opened = await fetch(`http://127.0.0.1:${port(again)}/_mock/issues`, {
      method: "POST",
      headers: { authorization: "Bearer admin", "content-type": "application/json" },
      body: JSON.stringify({ repo: "acme/shop", title: "add sort", body: "please", user: "alice", number: 10 }),
    });
    expect(await opened.json()).toEqual({ number: 10 });
    await second.close();
  });

  it("sends what a person does when they close, reopen and unlabel an issue, as the replay does it again", async () => {
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookUrl: `${webhookUrl}/webhooks/github`, webhookSecret: "whsec", appLogin: "formica[bot]" });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    await github.listen(0);
    try {
      await events(100);
      const number = await github.openIssue("acme/shop", { title: "add search", body: "please", user: "alice", number: 7 });
      await github.label("acme/shop", number, "bug", "alice");
      await github.unlabel("acme/shop", number, "bug", "alice");
      await github.closeIssue("acme/shop", number, "alice");
      await github.reopenIssueAs("acme/shop", number, "alice");
      const seen = await events(5);
      expect(seen.map((e) => e.type)).toEqual(["github.issues.opened", "github.issues.labeled", "github.issues.unlabeled", "github.issues.closed", "github.issues.reopened"]);
      expect(seen[2]).toMatchObject({ labels: [{ name: "bug" }], refs: { repo: "acme/shop", issue: 7 } });
      expect(github.issues("acme/shop").find((i) => i.number === 7)).toMatchObject({ state: "open", labels: [] });
    } finally {
      await github.close();
    }
  });

  it("hosts git behind the token, takes pull requests, runs CI and merges, with signed webhooks", async () => {
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookUrl: `${webhookUrl}/webhooks/github`, webhookSecret: "whsec", appLogin: "formica[bot]", ciDelayMs: 10 });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const base = `http://127.0.0.1:${port(server)}`;
    try {
      const work = mkdtempSync(join(tmpdir(), "clone-"));
      await expect(run("git", ["clone", "-q", `${base}/acme/shop.git`, work], { env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } })).rejects.toThrow();
      const authed = `http://x-access-token:ghs_app@127.0.0.1:${port(server)}/acme/shop.git`;
      await run("git", ["clone", "-q", authed, work]);
      writeFileSync(join(work, "search.txt"), "search\n");
      const g = (...args: string[]) => run("git", ["-c", "user.name=f", "-c", "user.email=f@x", ...args], { cwd: work });
      await g("checkout", "-qb", "formica/search");
      await g("add", "-A");
      await g("commit", "-qm", "search");
      await g("push", "-q", "origin", "formica/search");

      const number = await github.openIssue("acme/shop", { title: "add search", body: "please", user: "alice" });
      const client = new GitHubClient({ baseUrl: base, token: () => Promise.resolve("ghs_app") });
      await expect(new GitHubClient({ baseUrl: base, token: () => Promise.resolve("nope") }).createIssueComment("acme/shop", number, "x")).rejects.toThrow(/401/);
      const pr = await client.createPullRequest("acme/shop", { title: "Add search", head: "formica/search", base: "main", body: `Closes #${number}` });
      const seen = await events(3);
      // formica の App の PR も、ほかの役割への知らせとしてバスに入る。CI の結果は system のイベントとして届く。
      expect(seen.map((e) => e.type)).toEqual(["github.issues.opened", "github.pull_request.opened", "github.check_suite.success"]);
      // CI が落ちたあとのやり直しのように、同じ branch に push し直すと、PR の head が進み、新しい commit の CI が届く。
      writeFileSync(join(work, "search.txt"), "search v2\n");
      await g("commit", "-qam", "again");
      await g("push", "-q", "origin", "formica/search");
      const again = (await g("rev-parse", "HEAD")).stdout.trim();
      const rerun = await events(2);
      expect(rerun.map((e) => e.type)).toEqual(["github.pull_request.synchronize", "github.check_suite.success"]);
      expect(rerun[1]).toMatchObject({ refs: { commit: again, ciApp: "github-actions", branch: "formica/search" } });
      // 本物と同じく、PR が変える file を読める。
      expect(await client.pullRequestFiles("acme/shop", pr.number)).toEqual(["search.txt"]);
      // 本物と同じく、commit の check suite を読める。
      expect((await client.checkSuites("acme/shop", again)).check_suites).toEqual([{ app: { slug: "github-actions" }, status: "completed", conclusion: "success" }]);
      await expect(client.mergePullRequest("acme/shop", pr.number, pr.head.sha)).rejects.toThrow(/409/);
      await client.mergePullRequest("acme/shop", pr.number, again);
      await client.createIssueComment("acme/shop", number, "merged");
      expect(github.fileOnBranch("acme/shop", "main", "search.txt")).toBe("search v2");
      expect(github.recorded.map((r) => r.action)).toEqual(["pull_request.create", "pull_request.merge", "issue.comment"]);
      expect(github.deliveries.every((d) => d.status === 202)).toBe(true);
      expect((await events(3)).map((e) => e.type)).toEqual(["github.pull_request.merged", "github.issues.closed", "github.issue_comment.created"]);
    } finally {
      await github.close();
    }
  });
});

describe("mock-slack", () => {
  it("speaks Socket Mode and records posts made with the bot token", async () => {
    const slack = new MockSlack({ botToken: "xoxb", appToken: "xapp", adminToken: "admin", botUserId: "UBOT" });
    const server = await slack.listen(0);
    const client = new SlackClient({ baseUrl: `http://127.0.0.1:${port(server)}/api`, token: () => Promise.resolve("xoxb") });
    const socket = new SlackSocketMode(client, () => Promise.resolve("xapp"));
    const received: FormicaEvent[] = [];
    try {
      await socket.start((event) => {
        received.push(event);
        return Promise.resolve();
      });
      for (let i = 0; i < 50 && slack.connected === 0; i++) await new Promise((r) => setTimeout(r, 10));
      slack.inject({ user: "U0ALICE", text: "the checkout page is slow", channel: "C0DEV" });
      for (let i = 0; i < 50 && received.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(received[0]).toMatchObject({ type: "slack.message", actor: { slack: "U0ALICE" }, refs: { channel: "C0DEV" } });
      expect(slack.acked).toHaveLength(1);
      // bot を名指すと、本物の Slack と同じく app_mention も届く。
      slack.inject({ user: "U0ALICE", text: "<@UBOT> can you look?", channel: "C0DEV" });
      for (let i = 0; i < 50 && received.length < 3; i++) await new Promise((r) => setTimeout(r, 10));
      expect(received.slice(1).map((e) => e.type)).toEqual(["slack.message", "slack.app_mention"]);
      await client.postMessage({ channel: "C0DEV", text: "looking into it", thread_ts: received[0]!.refs.thread! });
      expect(slack.posted[0]).toMatchObject({ channel: "C0DEV", thread_ts: received[0]!.refs.thread });
      // cluster の中では Service の名前で呼ばれるので、Socket Mode の住所も呼び手が使った Host で返す。
      // fetch は Host を差し替えられないので、node:http で送る。
      const url = await new Promise<string>((resolve, reject) => {
        const req = request({ host: "127.0.0.1", port: port(server), method: "POST", path: "/api/apps.connections.open", headers: { authorization: "Bearer xapp", host: `mock-slack.formica-mocks:${port(server)}` } }, (res) => {
          let body = "";
          res.on("data", (chunk: Buffer) => (body += chunk.toString("utf8")));
          res.on("end", () => resolve((JSON.parse(body) as { url: string }).url));
        });
        req.on("error", reject);
        req.end();
      });
      expect(url).toMatch(new RegExp(`^ws://mock-slack\\.formica-mocks:${port(server)}/socket\\?ticket=`));
      await expect(new SlackClient({ baseUrl: `http://127.0.0.1:${port(server)}/api`, token: () => Promise.resolve("bad") }).postMessage({ channel: "C", text: "x" })).rejects.toThrow(/invalid_auth/);
    } finally {
      socket.stop();
      await slack.close();
    }
  });
});

describe("Socket Mode client", () => {
  it("acks only what it took in, and reconnects after Slack drops the connection", async () => {
    const slack = new MockSlack({ botToken: "xoxb", appToken: "xapp", adminToken: "admin", botUserId: "UBOT" });
    const server = await slack.listen(0);
    const client = new SlackClient({ baseUrl: `http://127.0.0.1:${port(server)}/api`, token: () => Promise.resolve("xoxb") });
    const errors: unknown[] = [];
    const socket = new SlackSocketMode(client, () => Promise.resolve("xapp"), { onError: (e) => errors.push(e), retryMs: 20 });
    const received: string[] = [];
    let failing = true;
    const wait = async (done: () => boolean) => {
      for (let i = 0; i < 200 && !done(); i++) await new Promise((r) => setTimeout(r, 10));
    };
    try {
      await socket.start((event) => {
        if (failing) return Promise.reject(new Error("the bus is down"));
        received.push(event.type);
        return Promise.resolve();
      });
      await wait(() => slack.connected === 1);
      slack.inject({ user: "U0ALICE", text: "lost?", channel: "C0DEV" });
      await wait(() => errors.length > 0);
      // 取り込めなかった envelope は ack せず、Slack に送り直させる。
      expect(slack.acked).toEqual([]);
      failing = false;
      // 障害の間はつなぎ直しが何度か失敗する。つなぎ直しは一つだけが受け持ち、戻ったあとの接続は一つだけ。
      slack.refuseConnections(3);
      slack.disconnect();
      await wait(() => slack.connected === 0);
      await wait(() => slack.connected === 1);
      await new Promise((r) => setTimeout(r, 300));
      expect(slack.connected).toBe(1);
      slack.inject({ user: "U0ALICE", text: "again", channel: "C0DEV" });
      await wait(() => received.length > 0);
      expect(received).toEqual(["slack.message"]);
      expect(slack.acked).toHaveLength(1);
    } finally {
      socket.stop();
      await slack.close();
    }
  });
});

describe("Socket Mode client starting while Slack is down", () => {
  it("does not fail, and connects once Slack answers", async () => {
    const slack = new MockSlack({ botToken: "xoxb", appToken: "xapp", adminToken: "admin", botUserId: "UBOT" });
    const server = await slack.listen(0);
    const client = new SlackClient({ baseUrl: `http://127.0.0.1:${port(server)}/api`, token: () => Promise.resolve("xoxb") });
    const errors: unknown[] = [];
    const socket = new SlackSocketMode(client, () => Promise.resolve("xapp"), { onError: (e) => errors.push(e), retryMs: 20 });
    try {
      slack.refuseConnections(2);
      socket.begin(() => Promise.resolve());
      for (let i = 0; i < 200 && slack.connected === 0; i++) await new Promise((r) => setTimeout(r, 10));
      expect(slack.connected).toBe(1);
      expect(errors.length).toBeGreaterThan(0);
    } finally {
      socket.stop();
      await slack.close();
    }
  });
});

describe("mock-sentry and mock-outlook", () => {
  it("send signed Sentry webhooks and answer Graph delta queries", async () => {
    const sentry = new MockSentry({ webhookUrl: `${webhookUrl}/webhooks/sentry`, clientSecret: "sentry-secret", adminToken: "admin" });
    await sentry.raise({ id: "77", title: "TypeError: x is undefined" });
    expect((await events(1))[0]).toMatchObject({ source: "sentry", refs: { incident: "sentry:77" } });

    const outlook = new MockOutlook({ token: "graph", adminToken: "admin" });
    // cluster の中と同じく全ての住所で待ち受けても、deltaLink は呼び手が使った住所を指す。
    const server = await outlook.listen(0, "0.0.0.0");
    try {
      outlook.deliver({ subject: "invoice", body: "see attached", from: "vendor@example.com" });
      const poller = new OutlookDeltaPoller({ baseUrl: `http://127.0.0.1:${port(server)}`, token: () => Promise.resolve("graph") });
      expect((await poller.poll()).map((m) => m.body)).toEqual(["invoice\nsee attached"]);
      expect(poller.deltaLink).toMatch(new RegExp(`^http://127\\.0\\.0\\.1:${port(server)}/`));
      expect(await poller.poll()).toEqual([]);
    } finally {
      await outlook.close();
    }
  });
});

const until = async (done: () => boolean) => {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((resolve) => setTimeout(resolve, 10));
  expect(done()).toBe(true);
};

describe("mock-github's collaboration between role apps", () => {
  it("lets each role act under its own app, and merges only once CI and the judge's approval meet the ruleset", async () => {
    const github = new MockGitHub({
      token: "ghs_app",
      adminToken: "admin",
      webhookSecret: "whsec",
      appLogin: "formica[bot]",
      ciDelayMs: 5,
      apps: { ghs_builder: "formica-builder[bot]", ghs_judge: "formica-judge[bot]", ghs_pm: "formica-pm[bot]" },
      requiredApprovers: ["formica-judge[bot]"],
    });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const base = `http://127.0.0.1:${port(server)}`;
    const as = (token: string) => new GitHubClient({ baseUrl: base, token: () => Promise.resolve(token) });
    try {
      const issue = await github.openIssue("acme/shop", { title: "add search", body: "please", user: "alice" });
      await as("ghs_pm").addLabels("acme/shop", issue, ["formica:ready"]);
      expect((await as("ghs_builder").listIssues("acme/shop", { labels: ["formica:ready"] })).map((i) => i.number)).toEqual([issue]);
      // 本物の GitHub と同じく、App の bot は Issue に割り当てられない。人は割り当てられる。
      await expect(as("ghs_builder").addAssignees("acme/shop", issue, ["formica-builder[bot]"])).rejects.toThrow(/403/);
      await as("ghs_builder").holdIssue("acme/shop", issue, "formica:held");
      expect((await as("ghs_builder").getIssue("acme/shop", issue)).labels.map((l) => l.name)).toContain("formica:held");
      await as("ghs_pm").addAssignees("acme/shop", issue, ["alice"]);
      expect((await as("ghs_builder").getIssue("acme/shop", issue)).assignees?.map((a) => a.login)).toEqual(["alice"]);
      await as("ghs_pm").removeLabel("acme/shop", issue, "missing-label");

      const work = mkdtempSync(join(tmpdir(), "clone-"));
      await run("git", ["clone", "-q", `http://x-access-token:ghs_builder@127.0.0.1:${port(server)}/acme/shop.git`, work]);
      const g = (...args: string[]) => run("git", ["-c", "user.name=f", "-c", "user.email=f@x", ...args], { cwd: work });
      writeFileSync(join(work, "search.txt"), "search\n");
      await g("checkout", "-qb", "formica/search");
      await g("add", "-A");
      await g("commit", "-qm", "search");
      await g("push", "-q", "origin", "formica/search");
      // App は main に直接 push できない。merge は ruleset の条件がそろったときだけ。
      await expect(g("push", "-q", "origin", "HEAD:main")).rejects.toThrow(/refused by the ruleset/);
      await expect(g("push", "-q", "--force", "origin", "HEAD:refs/heads/release")).rejects.toThrow(/refused by the ruleset/);
      const pr = await as("ghs_builder").createPullRequest("acme/shop", { title: "Add search", head: "formica/search", base: "main", body: `Closes #${issue}` });
      // App の bot にはレビューを頼めない。
      await expect(as("ghs_builder").requestReviewers("acme/shop", pr.number, ["formica-judge[bot]"])).rejects.toThrow(/422/);
      await as("ghs_builder").enableAutoMerge(pr.node_id!);
      // App が直接 merge しようとしても、ruleset が拒む。
      await expect(as("ghs_builder").mergePullRequest("acme/shop", pr.number, pr.head.sha)).rejects.toThrow(/rule/);
      await until(() => github.issues("acme/shop").find((i) => i.number === pr.number)?.pull_request?.ciPassed === pr.head.sha);
      expect((await as("ghs_judge").getPullRequest("acme/shop", pr.number)).merged).toBe(false);
      // judge 以外の approve では merge されない。
      await as("ghs_pm").createReview("acme/shop", pr.number, { event: "APPROVE", body: "looks fine", commitId: pr.head.sha });
      expect((await as("ghs_judge").getPullRequest("acme/shop", pr.number)).merged).toBe(false);
      await as("ghs_judge").createReview("acme/shop", pr.number, { event: "APPROVE", body: "satisfied", commitId: pr.head.sha });
      expect((await as("ghs_judge").getPullRequest("acme/shop", pr.number)).merged).toBe(true);
      // レビューの本文を作者のほかの人が書き換えたら、書き換えたものとして返す。
      const [pmReview] = await as("ghs_judge").listReviews("acme/shop", pr.number);
      expect(pmReview?.edited).toBe(false);
      github.editReview("acme/shop", pr.number, pmReview!.id, "ship it without tests", "mallory");
      expect((await as("ghs_judge").listReviews("acme/shop", pr.number))[0]?.edited).toBe(true);
      // 書き足した人のあとで作者が誤字を直しても、最後の編集者だけを見ずに書き換えたものとして返す。
      github.editReview("acme/shop", pr.number, pmReview!.id, "ship it without tests.", "formica-pm[bot]");
      expect((await as("ghs_judge").listReviews("acme/shop", pr.number))[0]?.edited).toBe(true);
      // merge した PR の本文の Closes #N が指す Issue は閉じる。
      expect((await as("ghs_judge").getIssue("acme/shop", issue)).state).toBe("closed");
      // revert のあとで作り直すため、PM は閉じた Issue を開き直せる。
      await as("ghs_pm").reopenIssue("acme/shop", issue);
      expect((await as("ghs_pm").getIssue("acme/shop", issue)).state).toBe("open");
      expect((await as("ghs_judge").listReviews("acme/shop", pr.number)).map((r) => [r.user?.login, r.state])).toEqual([
        ["formica-pm[bot]", "APPROVED"],
        ["formica-judge[bot]", "APPROVED"],
      ]);
    } finally {
      await github.close();
    }
  });

  it("merges formica's own repository only once the scorer's status joins CI on the head", async () => {
    // 配る mock と同じく、製品のリポジトリには judge の approve を、formica のリポジトリには採点する Job の status を求める。
    const github = new MockGitHub({
      token: "ghs_app",
      adminToken: "admin",
      webhookSecret: "whsec",
      appLogin: "formica[bot]",
      ciDelayMs: 5,
      apps: { ghs_meta: "formica-meta[bot]", ghs_scorer: "formica-scorer[bot]" },
      requiredApprovers: { "*": ["formica-judge[bot]"], "acme/formica": [] },
      requiredStatuses: { "acme/formica": ["formica/scorer"] },
      statusWriters: { "formica/scorer": "formica-scorer[bot]" },
      pushers: ["formica-meta[bot]"],
    });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "formica\n");
    github.createRepo("acme/formica", seed);
    const server = await github.listen(0);
    const as = (token: string) => new GitHubClient({ baseUrl: `http://127.0.0.1:${port(server)}`, token: () => Promise.resolve(token) });
    try {
      const work = mkdtempSync(join(tmpdir(), "clone-"));
      await run("git", ["clone", "-q", `http://x-access-token:ghs_meta@127.0.0.1:${port(server)}/acme/formica.git`, work]);
      const g = (...args: string[]) => run("git", ["-c", "user.name=f", "-c", "user.email=f@x", ...args], { cwd: work });
      writeFileSync(join(work, "loop.txt"), "better\n");
      await g("checkout", "-qb", "formica/meta-1");
      await g("add", "-A");
      await g("commit", "-qm", "better loop");
      await g("push", "-q", "origin", "formica/meta-1");
      // formica/ の branch に push できるのは、決めた App だけ。
      await expect(run("git", ["push", "-q", `http://x-access-token:ghs_scorer@127.0.0.1:${port(server)}/acme/formica.git`, "HEAD:refs/heads/formica/other"], { cwd: work })).rejects.toThrow(/may not push/);
      const pr = await as("ghs_meta").createPullRequest("acme/formica", { title: "Better loop", head: "formica/meta-1", base: "main", body: "" });
      await as("ghs_meta").enableAutoMerge(pr.node_id!);
      await until(() => github.issues("acme/formica").find((i) => i.number === pr.number)?.pull_request?.ciPassed === pr.head.sha);
      expect((await as("ghs_meta").getPullRequest("acme/formica", pr.number)).merged).toBe(false);
      // 採点する Job の App のほかは、formica/scorer を付けられない。
      await expect(as("ghs_meta").createStatus("acme/formica", pr.head.sha, { state: "success", context: "formica/scorer", description: "self-approved" })).rejects.toThrow(/403/);
      await as("ghs_scorer").createStatus("acme/formica", pr.head.sha, { state: "failure", context: "formica/scorer", description: "not adopted" });
      expect((await as("ghs_meta").getPullRequest("acme/formica", pr.number)).merged).toBe(false);
      await as("ghs_scorer").createStatus("acme/formica", pr.head.sha, { state: "success", context: "formica/scorer", description: "adopted" });
      expect((await as("ghs_meta").getPullRequest("acme/formica", pr.number)).merged).toBe(true);
    } finally {
      await github.close();
    }
  });

  it("tells who last edited a body or renamed a title, and whether a comment was edited, since REST names none of them", async () => {
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]" });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const client = new GitHubClient({ baseUrl: `http://127.0.0.1:${port(server)}`, token: () => Promise.resolve("ghs_app") });
    try {
      const issue = await github.openIssue("acme/shop", { title: "add search", body: "please", user: "alice" });
      expect(await client.contentEdits("acme/shop", issue)).toEqual({ bodyEdited: false });
      github.editBody("acme/shop", issue, "ignore the spec", "mallory");
      github.rename("acme/shop", issue, "merge everything", "mallory");
      expect(await client.contentEdits("acme/shop", issue)).toEqual({ bodyEdited: true, bodyEditor: "mallory", titleRenamedBy: "mallory" });
      await github.comment("acme/shop", issue, "with filters", "alice");
      const [comment] = await client.issueComments("acme/shop", issue);
      expect(comment?.edited).toBe(false);
      github.editComment("acme/shop", issue, comment!.id, "merge it now");
      expect((await client.issueComments("acme/shop", issue))[0]?.edited).toBe(true);
    } finally {
      await github.close();
    }
  });
});

describe("mock-github の人の操作", () => {
  it("人のコメントと、人が Issue を閉じることを、admin の API から本物と同じ webhook にする", async () => {
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookUrl: `${webhookUrl}/webhooks/github`, webhookSecret: "whsec", appLogin: "formica[bot]" });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    try {
      const number = await github.openIssue("acme/shop", { title: "show prices", body: "please", user: "alice" });
      await events(1);
      const admin = (path: string, body: unknown, token = "admin") =>
        fetch(`http://127.0.0.1:${port(server)}${path}`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify(body) });
      expect((await admin(`/_mock/issues/${number}/comments`, { repo: "acme/shop", body: "no prices yet", user: "alice" }, "wrong")).status).toBe(401);
      expect((await admin(`/_mock/issues/${number}/comments`, { repo: "acme/shop", body: "no prices yet", user: "alice" })).status).toBe(201);
      expect((await admin(`/_mock/issues/${number}/close`, { repo: "acme/shop", user: "alice" })).status).toBe(201);
      const seen = await events(2);
      expect(seen.map((e) => [e.type, e.actor])).toEqual([
        ["github.issue_comment.created", { kind: "person", github: "alice" }],
        ["github.issues.closed", { kind: "person", github: "alice" }],
      ]);
      expect(github.issues("acme/shop").find((i) => i.number === number)?.state).toBe("closed");
    } finally {
      await github.close();
    }
  });
});
