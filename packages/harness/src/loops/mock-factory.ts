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
import { BacklogDoc, type BacklogItem } from "../roles/backlog.ts";
import type { InnerLoopResult } from "../roles/inner-loop.ts";
import { startFormica, WELL_KNOWN_SESSIONS, type Formica } from "../runtime.ts";
import { readSession, totalCost } from "./costs.ts";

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
  /** 作業ツリーの bundle や spec の置き場。採点の Job と分け合うときに渡す。省くとこの process のメモリに置く。 */
  readonly objects?: ObjectStore;
  /** holdout。judge と QA をこの process で動かすときだけ使う。 */
  readonly holdout?: ObjectStore;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** formica 全体を動かすときの役割。 */
export const FACTORY_ROLES: readonly Role[] = ["triage", "pm", "qa", "planner", "builder", "judge", "publisher"];

export interface TaskOutcome {
  readonly key: string;
  readonly status: BacklogItem["status"];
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
    const connector = new Connector({ bus, objects, rules: { selfGitHub: ["formica[bot]"], selfSlack: ["UFORMICA"], dropTypes: [] } });
    // mock の秘密は、この process の中だけで使う使い捨ての値にする。
    const secret = crypto.randomUUID();
    const token = crypto.randomUUID();
    const hook = await startWebhookServer({ connector, secrets: { get: () => Promise.resolve(secret) } }, { port: 0 });
    const github = new MockGitHub({ token, adminToken: crypto.randomUUID(), webhookSecret: secret, appLogin: "formica[bot]", webhookUrl: `http://127.0.0.1:${port(hook)}/webhooks/github`, ciDelayMs: 50 });
    for (const repo of options.repos) github.createRepo(repo.name, repo.dir);
    const githubServer = await github.listen(0);
    const slack = new MockSlack({ botToken: token, appToken: crypto.randomUUID(), adminToken: crypto.randomUUID(), botUserId: "UFORMICA" });
    const slackServer = await slack.listen(0);
    const githubUrl = `http://127.0.0.1:${port(githubServer)}`;
    const formica = await startFormica({
      pool: options.pool,
      schema: options.schema,
      holder: "mock-factory",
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
      github: new GitHubClient({ baseUrl: githubUrl, token: () => Promise.resolve(token) }),
      git: { baseUrl: githubUrl, token: () => Promise.resolve(token) },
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

  /** archive から取り出したイベントを、そのままバスに流す。本文は本番の置き場から写す。 */
  async inject(event: FormicaEvent): Promise<void> {
    if (event.bodyRef !== undefined && this.#options.eventBodies !== undefined) {
      const body = await this.#options.eventBodies.get(event.bodyRef);
      if (body !== undefined) await this.objects.put(event.bodyRef, body);
    }
    await this.bus.publish(event);
  }

  /**
   * backlog の項目がどれも終わるか、回数が尽きるまで回す。expected を省くと、項目が終わったまま quiet 回だけ
   * 何も増えなくなるまで回す。再生では、流したイベントからいくつの項目ができるかを前もって知らないため。
   */
  async run(rounds: number, expected?: number, quiet = 200, budget?: number): Promise<void> {
    let still = 0;
    let seen = -1;
    for (let i = 0; i < rounds; i++) {
      await this.formica.tick(BACKGROUND_CONTEXT);
      // 予算を使い切ったら、そこで止める。新旧を同じ予算で比べるので、どちらも予算の中で終えたものだけが点になる。
      if (budget !== undefined && i % 20 === 0 && (await totalCost(this.#options.pool, this.#options.schema)) >= budget) return;
      const items = await this.#backlog();
      const settled = items.every((item) => ["done", "failed", "dropped", "waiting-harness"].includes(item.status));
      if (expected !== undefined) {
        if (items.length >= expected && settled) return;
      } else {
        still = settled && items.length === seen ? still + 1 : 0;
        seen = items.length;
        if (still >= quiet && items.length > 0) return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
  }

  async #backlog(): Promise<BacklogItem[]> {
    const harness = this.formica.workers.get("pm")?.harness(WELL_KNOWN_SESSIONS.pm);
    if (harness === undefined) return [];
    const root = await harness.root(BACKGROUND_CONTEXT);
    return [...((await harness.snapshot(BacklogDoc, root.id, BACKGROUND_CONTEXT))?.items ?? [])];
  }

  /** 各 task の satisfaction と、すべての session が使ったお金。 */
  async results(): Promise<{ tasks: TaskOutcome[]; cost: number }> {
    const items = await this.#backlog();
    const tasks: TaskOutcome[] = [];
    for (const item of items) {
      let satisfaction = 0;
      if (item.taskId !== undefined) {
        const record = await readSession(this.#options.pool, this.#options.schema, WELL_KNOWN_SESSIONS.pm, (harness) => harness.getTask<InnerLoopResult>(item.taskId as never, BACKGROUND_CONTEXT));
        const outcome = record?.state.status === "terminal" ? record.state.outcome : undefined;
        satisfaction = outcome?.status === "completed" ? (outcome.result.satisfaction ?? 0) : 0;
      }
      tasks.push({ key: item.key, status: item.status, satisfaction });
    }
    return { tasks, cost: await totalCost(this.#options.pool, this.#options.schema) };
  }

  async close(): Promise<void> {
    await this.formica.stop();
    await this.github.close();
    await this.slack.close();
    for (const server of this.#servers) server.close();
  }
}
