import type { Server } from "node:http";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { Connector, GitHubClient, SlackClient, startWebhookServer } from "@formica/connectors";
import {
  MemoryBus,
  MemoryObjectStore,
  type ConfigRegistry,
  type FixedLayerRules,
  type FormicaEvent,
  type ObjectStore,
  type Role,
} from "@formica/core";
import { MockGitHub, MockSlack } from "@formica/mocks";
import type { TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider, type SandboxProvider } from "@formica/sandbox";
import type { Pool } from "pg";
import { COLLEAGUE_ROLES } from "../colleague.ts";
import { LABELS } from "../extensions/github.ts";
import { startFormica, type Formica } from "../runtime.ts";
import { totalCost } from "./costs.ts";

const port = (server: Server) => (server.address() as { port: number }).port;

export interface MockFactoryOptions {
  readonly pool: Pool;
  /** 毎回新しい schema にして、ほかのベンチマークや本番の session と混ざらないようにする。 */
  readonly schema: string;
  readonly models: Models;
  readonly model: ModelRef;
  readonly rules: () => FixedLayerRules;
  readonly policy: () => TrustPolicy;
  readonly fixed: ObjectStore;
  /** mock-github に作るリポジトリ。中身はローカルのディレクトリから取る。 */
  readonly repos: readonly { readonly name: string; readonly dir: string }[];
  readonly configs?: ConfigRegistry;
  /** 本番のイベントの本文の置き場。再生のときに、本文の参照を読めるようにする。 */
  readonly eventBodies?: ObjectStore;
  readonly sandboxes?: SandboxProvider;
  /**
   * この process で動かす役割。評価の Job では judge と QA を外し、固定層のイメージで動く採点の Job が同じ schema の上で受け持つ。
   * 省くと全部の役割を動かす。
   */
  readonly roles?: readonly Role[];
  /** 役割ごとに、役割の会話と作業の session のどちらを受け持つか。評価の Job では judge と QA の会話だけをここで受け持つ。 */
  readonly scopes?: Readonly<Partial<Record<Role, "all" | "colleague" | "desks">>>;
  /** 作業ツリーの bundle や spec の置き場。採点の Job と分け合うときに渡す。省くとこの process のメモリに置く。 */
  readonly objects?: ObjectStore;
  /** holdout。judge と QA をこの process で動かすときだけ使う。 */
  readonly holdout?: ObjectStore;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** formica 全体を動かすときの役割。GitHub で協働する役割のすべて。 */
export const FACTORY_ROLES: readonly Role[] = COLLEAGUE_ROLES;

/** mock の上の役割の GitHub App の login。本物と同じく、役割ごとに別の App で書く。 */
export const MOCK_LOGINS: Readonly<Record<Role, string>> = Object.fromEntries(["triage", "pm", "qa", "planner", "builder", "judge", "outer", "meta"].map((r) => [r, `formica-${r}[bot]`])) as never;

export interface TaskOutcome {
  readonly key: string;
  readonly status: "done" | "failed" | "waiting-harness" | "running";
  readonly satisfaction: number;
}

/**
 * formica 全体を mock の上で動かす。ベンチマークと Harness Improvement Loop の再生はどちらもこれを使うので、
 * 本物のサービスなしに formica 全体を試せる。mock は loopback にだけ bind し、外から届く口は作らない。
 */
export class MockFactory {
  readonly formica: Formica;
  readonly github: MockGitHub;
  readonly slack: MockSlack;
  readonly bus: MemoryBus;
  readonly objects: ObjectStore;
  readonly holdout: ObjectStore;
  readonly #servers: Server[];
  readonly #options: MockFactoryOptions;

  private constructor(options: MockFactoryOptions, parts: Omit<MockFactory, "results" | "inject" | "run" | "close" | "openIssue">, servers: Server[]) {
    this.#options = options;
    this.formica = parts.formica;
    this.github = parts.github;
    this.slack = parts.slack;
    this.bus = parts.bus;
    this.objects = parts.objects;
    this.holdout = parts.holdout;
    this.#servers = servers;
  }

  static async start(options: MockFactoryOptions): Promise<MockFactory> {
    const bus = new MemoryBus();
    const objects = options.objects ?? new MemoryObjectStore();
    const holdout = options.holdout ?? new MemoryObjectStore();
    const connector = new Connector({ bus, objects, rules: { selfSlack: ["UFORMICA"], dropTypes: [] } });
    // mock の秘密は、この process の中だけで使う使い捨ての値にする。
    const secret = crypto.randomUUID();
    const token = crypto.randomUUID();
    const hook = await startWebhookServer({ connector, secrets: { get: () => Promise.resolve(secret) } }, { port: 0 });
    // 役割ごとに別のトークンの App を置き、本物の ruleset と同じく、CI と judge の App の approve がそろった PR だけを merge する。
    const tokens = Object.fromEntries(Object.keys(MOCK_LOGINS).map((role) => [role, crypto.randomUUID()])) as Record<Role, string>;
    const github = new MockGitHub({
      token,
      adminToken: crypto.randomUUID(),
      webhookSecret: secret,
      appLogin: "formica[bot]",
      webhookUrl: `http://127.0.0.1:${port(hook)}/webhooks/github`,
      ciDelayMs: 50,
      apps: Object.fromEntries(Object.entries(tokens).map(([role, t]) => [t, MOCK_LOGINS[role as Role]])),
      requiredApprovers: [MOCK_LOGINS.judge],
      // 製品のリポジトリの ruleset と同じく、judge の App が付ける status も merge の条件にし、ほかの App には付けさせない。
      requiredStatuses: Object.fromEntries(options.repos.map((r) => [r.name, ["formica/judge"]])),
      statusWriters: { "formica/judge": MOCK_LOGINS.judge },
      pushers: { "*": [MOCK_LOGINS.builder], "acme/formica": [MOCK_LOGINS.meta] },
    });
    for (const repo of options.repos) github.createRepo(repo.name, repo.dir);
    const githubServer = await github.listen(0);
    const slack = new MockSlack({ botToken: token, appToken: crypto.randomUUID(), adminToken: crypto.randomUUID(), botUserId: "UFORMICA" });
    const slackServer = await slack.listen(0);
    const githubUrl = `http://127.0.0.1:${port(githubServer)}`;
    const formica = await startFormica({
      pool: options.pool,
      schema: options.schema,
      holder: "mock-factory",
      // 評価で流す formica は、固定層が評価に分けた分の TPM だけを使う。
      budget: "evaluation",
      roles: options.roles ?? FACTORY_ROLES,
      // mock の上の formica 自身のリポジトリ。ベンチマークの case には無いので、ここへの merge は起きない。
      formicaRepo: "acme/formica",
      models: options.models,
      model: options.model,
      rules: options.rules,
      policy: options.policy,
      objects,
      holdout,
      fixed: options.fixed,
      sandboxes: options.sandboxes ?? new LocalDaemonProvider(),
      sandboxPool: "node",
      identities: Object.fromEntries(
        (Object.keys(MOCK_LOGINS) as Role[]).map((role) => [
          role,
          { login: MOCK_LOGINS[role], github: new GitHubClient({ baseUrl: githubUrl, token: () => Promise.resolve(tokens[role]) }), git: { baseUrl: githubUrl, token: () => Promise.resolve(tokens[role]) } },
        ]),
      ),
      logins: MOCK_LOGINS,
      ...(options.scopes === undefined ? {} : { scopes: options.scopes }),
      slack: new SlackClient({ baseUrl: `http://127.0.0.1:${port(slackServer)}/api`, token: () => Promise.resolve(token) }),
      bus,
      idleGraceMs: 60_000,
      pollMs: 10,
      ...(options.configs === undefined ? {} : { configs: options.configs }),
      ...(options.log === undefined ? {} : { log: options.log }),
    });
    return new MockFactory(options, { formica, github, slack, bus, objects, holdout }, [hook, githubServer, slackServer]);
  }

  /** 人が Issue を立てたことにする。webhook から入る。 */
  openIssue(repo: string, issue: { title: string; body: string; user: string }): Promise<number> {
    return this.github.openIssue(repo, issue);
  }

  /**
   * archive から取り出したイベントを流し直す。役割は GitHub を読み直して仕事を決めるので、人が GitHub でしたことは mock の GitHub
   * の上でもう一度行う。Issue は記録と同じ番号で立て、本文は本番の置き場から写す。formica の役割の書き込みは、再生される
   * formica が自分でし直すので流さない。人が Issue を閉じた、開き直した、ラベルを外したことも、記録と違う履歴で採点しないよう
   * し直す。PR の番号は再生の中で変わるので、PR への人の動きはし直さない。GitHub のほかの送信元のイベントは、そのままバスに流す。
   */
  async inject(event: FormicaEvent): Promise<void> {
    const body = event.bodyRef === undefined ? undefined : await this.#options.eventBodies?.get(event.bodyRef);
    if (event.source !== "github") {
      if (event.bodyRef !== undefined && body !== undefined) await this.objects.put(event.bodyRef, body);
      return this.bus.publish(event);
    }
    // GitHub の security の alert は人の動きではなく、本番では connector がバスに入れて triage が受ける。再生でも同じくバスに
    // 流す。流さないと、採点はその alert を仕事に数えるのに、再生の formica は一度も受け取れず、どの候補も 0 点になる。
    if (event.type.startsWith("github.security_alert.")) {
      if (event.bodyRef !== undefined && body !== undefined) await this.objects.put(event.bodyRef, body);
      return this.bus.publish(event);
    }
    const { repo, issue } = event.refs;
    const login = event.actor.kind === "person" ? event.actor.github : undefined;
    if (repo === undefined || issue === undefined || login === undefined || Object.values(MOCK_LOGINS).includes(login)) return;
    // mock には、再生の範囲の中で立った Issue と、固定層のベンチマークの雛形があるリポジトリだけがある。範囲より前に立った Issue と
    // 雛形の無いリポジトリへの動きはし直せないので飛ばす。投げると、その週の再生が丸ごと落ちる。採点もそれらを仕事に数えない。
    if (!this.github.hasRepo(repo) || (event.type !== "github.issues.opened" && !this.github.hasIssue(repo, issue))) return;
    const text = body === undefined ? "" : new TextDecoder().decode(body);
    if (event.type === "github.issues.opened") {
      // 立てたときの本文は、題と本文を空行でつないだもの。
      const [title, ...rest] = text.split("\n\n");
      await this.github.openIssue(repo, { title: title || `Issue ${issue}`, body: rest.join("\n\n"), user: login, number: issue });
    } else if (event.type === "github.issues.labeled" && event.labels?.[0] !== undefined) {
      await this.github.label(repo, issue, event.labels[0].name, login);
    } else if (event.type === "github.issue_comment.created" && text !== "") {
      await this.github.comment(repo, issue, text, login);
    } else if (event.refs.pullRequest === undefined && event.type === "github.issues.closed") {
      await this.github.closeIssue(repo, issue, login);
    } else if (event.refs.pullRequest === undefined && event.type === "github.issues.reopened") {
      await this.github.reopenIssueAs(repo, issue, login);
    } else if (event.type === "github.issues.unlabeled" && event.labels?.[0] !== undefined) {
      await this.github.unlabel(repo, issue, event.labels[0].name, login);
    }
  }

  /**
   * formica が受けた Issue がどれも終わるか、回数が尽きるまで回す。expected を省くと、quiet 回のあいだ GitHub に何も書かれなく
   * なるまで回す。再生では、流したイベントからいくつの Issue ができるかを前もって知らないため。
   */
  async run(rounds: number, expected?: number, quiet = 200, budget?: number): Promise<void> {
    let still = 0;
    let seen = -1;
    for (let i = 0; i < rounds; i++) {
      await this.formica.tick(BACKGROUND_CONTEXT);
      // 予算を使い切ったら、そこで止める。新旧を同じ予算で比べるので、どちらも予算の中で終えたものだけが点になる。
      if (budget !== undefined && i % 20 === 0 && (await totalCost(this.#options.pool, this.#options.schema)) >= budget) return;
      const tasks = this.#tasks();
      const settled = tasks.every((t) => t.status !== "running");
      if (expected !== undefined) {
        if (tasks.length >= expected && settled) return;
      } else {
        const written = this.github.recorded.length;
        still = written === seen ? still + 1 : 0;
        seen = written;
        if (still >= quiet && tasks.length > 0 && settled) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  /** formica が受けた Issue と、その行方。backlog は GitHub の Issue そのものなので、mock の GitHub から読む。 */
  #tasks(): TaskOutcome[] {
    const out: TaskOutcome[] = [];
    for (const repo of this.#options.repos) {
      for (const issue of this.github.issues(repo.name)) {
        if (issue.pull_request !== undefined) continue;
        const labels = issue.labels.map((l) => l.name);
        if (!labels.includes(LABELS.triaged)) continue;
        const status = issue.state === "closed" ? "done" : labels.includes(LABELS.gaveUp) ? "failed" : labels.includes(LABELS.blocked) ? "waiting-harness" : "running";
        // satisfaction は、その Issue の PR に judge の App が最後に書いたレビューから読む。採点は採点する process が別に数える。
        const reviews = this.github
          .issues(repo.name)
          .filter((pr) => pr.pull_request?.head === `formica/issue-${issue.number}`)
          .flatMap((pr) => pr.pull_request?.reviews ?? [])
          .filter((r) => r.user.login === MOCK_LOGINS.judge && r.state !== "COMMENTED");
        const satisfaction = Number(/Satisfaction ([\d.]+)/.exec(reviews.at(-1)?.body ?? "")?.[1] ?? 0);
        out.push({ key: `${repo.name}#${issue.number}`, status, satisfaction });
      }
    }
    return out;
  }

  /** 各 Issue の行方と satisfaction と、すべての session が使ったお金。 */
  async results(): Promise<{ tasks: TaskOutcome[]; cost: number }> {
    return { tasks: this.#tasks(), cost: await totalCost(this.#options.pool, this.#options.schema) };
  }

  async close(): Promise<void> {
    await this.formica.stop();
    await this.github.close();
    await this.slack.close();
    for (const server of this.#servers) server.close();
  }
}
