import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { GitHubClient, SlackClient } from "@formica/connectors";
import type { Bus, ConfigRegistry, FixedLayerRules, ObjectStore, Role } from "@formica/core";
import type { TrustPolicy } from "@formica/policy";
import { SandboxRouter, type SandboxProvider } from "@formica/sandbox";
import { isStopped } from "@formica/core";
import {
  migrate,
  PostgresConfigRegistry,
  PostgresEventStore,
  PostgresMemoryStore,
  PostgresSessionDirectory,
  applyGrants,
  migrateConfigs,
} from "@formica/storage-postgres";
import type { Pool } from "pg";
import type { LspServerConfig } from "./extensions/lsp.ts";
import { Inbox } from "./inbox.ts";
import { readSession } from "./loops/costs.ts";
import type { Evaluations } from "./loops/evaluation.ts";
import { BacklogDoc } from "./roles/backlog.ts";
import { digestSession, INNER_LOG_ROLES } from "./loops/inner-log.ts";
import type { InnerResult } from "./roles/outer.ts";
import type { RoleDeps } from "./roles/common.ts";
import { Worker, type RoleRuntime } from "./worker.ts";

/** 常駐する session の ID。PM と triage と、Issue を立てるための publisher は一つずつ。 */
export const WELL_KNOWN_SESSIONS = { pm: "pm", triage: "triage", publisher: "publisher" } as const;

/** 改善のループの session。どちらも一つの会話で、毎日と毎週の task を持つ。 */
export const LOOP_SESSIONS = { outer: "outer", meta: "meta" } as const;

export interface FormicaOptions {
  readonly pool: Pool;
  readonly schema: string;
  /** Pod の名前。 */
  readonly holder: string;
  /** この process が受け持つ役割。本番では Agent の CRD ごとに一つの役割の Deployment になる。 */
  readonly roles: readonly Role[];
  readonly models: Models;
  readonly model: ModelRef;
  readonly smallModel?: ModelRef;
  readonly rules: () => FixedLayerRules;
  readonly policy: () => TrustPolicy;
  readonly objects: ObjectStore;
  readonly holdout?: ObjectStore;
  readonly verdicts?: ObjectStore;
  readonly formicaRepo?: string;
  readonly appLogin?: string;
  readonly fixed?: ObjectStore;
  readonly sandboxes: SandboxProvider;
  readonly sandboxPool: string;
  readonly sandboxIdleMs?: number;
  readonly github?: GitHubClient;
  readonly git?: RoleDeps["git"];
  readonly slack?: SlackClient;
  /** triage の役割の process がバスを読み、inbox を回す。 */
  readonly bus?: Bus;
  readonly lsp?: readonly LspServerConfig[];
  readonly now?: () => number;
  readonly pollMs?: number;
  readonly idleGraceMs?: number;
  readonly leaseTtlMs?: number;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
  /** 設定の版の置き場。ベンチマークでは、比べる版に固定したものを渡す。 */
  readonly configs?: ConfigRegistry;
  /** 設定の版の schema。本番では Outer の改善役の利用者が持つ別の schema で、ほかの役割は読むだけ。無ければ schema と同じ。 */
  readonly configsSchema?: string;
  /** この process が設定の版の schema の持ち主なら、読ませる利用者。Outer の改善役の process だけが渡す。 */
  readonly configsReaders?: readonly string[];
  /** 本番の schema の migration を流すか。持ち主ではない Outer の改善役の process は流さず、持ち主が流し終えた表を使う。 */
  readonly migrate?: boolean;
  /**
   * 本番の schema の持ち主が、その役割の session の行だけを使わせる利用者。Meta が自動で merge できるコードが動く builder の
   * process は、この利用者でつなぐ。
   */
  readonly confine?: readonly { readonly user: string; readonly role: string; readonly replies: { readonly to: string; readonly keyPrefix: string } }[];
  /** 本番の schema の持ち主が、表を使わせるほかの利用者。Outer の改善役の利用者に session の表を使わせる。 */
  readonly shareWith?: readonly string[];
  /** Agent の YAML で選んだ extension と、足した extension。 */
  readonly selectedExtensions?: readonly string[];
  readonly extraExtensions?: RoleDeps["extraExtensions"];
  readonly contextWindow?: number;
  /** Outer Loop と Harness Improvement Loop の採用条件と、ベンチマークと再生の Job。 */
  /** Outer と Meta の改善役が使う評価の Job。採否は評価の Job が決めるので、ループは採否の道具を持たない。 */
  readonly loops?: { readonly evaluations: Evaluations; readonly formicaRepo: string };
}

export interface Formica {
  readonly workers: ReadonlyMap<Role, Worker>;
  readonly inbox?: Inbox;
  readonly router: SandboxRouter;
  /** すべての worker と inbox を一回ずつ回す。テストから呼ぶ。 */
  tick(context?: Context): Promise<void>;
  /** NOTIFY と poll で回り続ける。止めるときは signal を abort する。 */
  run(signal: AbortSignal): Promise<void>;
  stop(): Promise<void>;
}

/** 役割の実装を選ぶ。 */
/**
 * 役割の実装は、その役割を動かす process でだけ読み込む。Meta が自動で merge できる planner や builder のコードを、GitHub の
 * トークンを持つ publisher や、採点の境界を持つ役割の process で動かさないため。
 */
async function runtimeFor(
  role: Role,
  deps: RoleDeps,
  lsp: readonly LspServerConfig[] | undefined,
  loops: (FormicaOptions["loops"] & { readonly innerResults: () => Promise<readonly InnerResult[]>; readonly innerSession?: (key: string) => Promise<string> }) | undefined,
): Promise<RoleRuntime> {
  switch (role) {
    case "triage":
      return (await import("./roles/triage.ts")).triageRole(deps);
    case "pm":
      return (await import("./roles/pm.ts")).pmRole(deps);
    case "qa":
      return (await import("./roles/qa.ts")).qaRole(deps);
    case "planner":
      return (await import("./roles/planner.ts")).plannerRole(deps);
    case "builder":
      return (await import("./roles/builder.ts")).builderRole({ ...deps, ...(lsp === undefined ? {} : { lsp }) });
    case "judge":
      return (await import("./roles/judge.ts")).judgeRole(deps);
    case "publisher":
      return (await import("./roles/publisher.ts")).publisherRole(deps);
    case "outer":
      if (loops === undefined) throw new Error("outer needs the adoption policy and the evaluation jobs");
      return (await import("./roles/outer.ts")).outerRole({ ...deps, ...loops });
    case "meta":
      if (loops === undefined) throw new Error("meta needs the adoption policy and the evaluation jobs");
      return (await import("./roles/meta.ts")).metaRole({ ...deps, ...loops });
  }
}

/** formica の process を組み立てる。migration を流し、常駐する session を作り、役割ごとの worker を用意する。 */
export async function startFormica(options: FormicaOptions): Promise<Formica> {
  const client = await options.pool.connect();
  try {
    if (options.migrate !== false) await migrate(client, options.schema);
    await applyGrants(client, options.schema, { shareWith: options.shareWith ?? [], confine: options.confine ?? [] });
    if (options.configsSchema !== undefined && options.configsReaders !== undefined) await migrateConfigs(client, options.configsSchema, options.configsReaders);
  } finally {
    client.release();
  }
  const directory = new PostgresSessionDirectory(options.pool, options.schema);
  // 常駐する session は、本番の schema の持ち主の process が作る。持ち主でない利用者の process は、作り終えたものを使う。
  if (options.migrate !== false) for (const [role, sessionId] of Object.entries(WELL_KNOWN_SESSIONS)) await directory.create({ sessionId, role: role as Role });
  for (const [role, sessionId] of Object.entries(LOOP_SESSIONS)) {
    if (options.roles.includes(role as Role)) await directory.create({ sessionId, role: role as Role });
  }
  // Inner Loop の結果は PM の backlog から、PM の session に書かずに読む。
  const innerResults = () =>
    readSession(options.pool, options.schema, WELL_KNOWN_SESSIONS.pm, async (harness) => {
      const root = await harness.root(BACKGROUND_CONTEXT);
      const items = (await harness.snapshot(BacklogDoc, root.id, BACKGROUND_CONTEXT))?.items ?? [];
      return items.map((i) => ({ key: i.key, status: i.status, attempts: i.attempts, ...(i.note === undefined ? {} : { note: i.note }) }));
    });
  // Inner Loop の一つの task の session ログ。PM の backlog から task を引き、その task が持つ planner と builder の session を読む。
  const innerSession = async (key: string): Promise<string> => {
    const taskId = await readSession(options.pool, options.schema, WELL_KNOWN_SESSIONS.pm, async (harness) => {
      const root = await harness.root(BACKGROUND_CONTEXT);
      return ((await harness.snapshot(BacklogDoc, root.id, BACKGROUND_CONTEXT))?.items ?? []).find((i) => i.key === key)?.taskId;
    });
    if (taskId === undefined) return `No Inner Loop task for ${key}.`;
    const lines: string[] = [];
    for (const owned of await directory.ownedBy({ sessionId: WELL_KNOWN_SESSIONS.pm, taskId })) {
      if (!INNER_LOG_ROLES.includes(owned.role)) continue;
      lines.push(`## ${owned.role} ${owned.sessionId}`, ...(await readSession(options.pool, options.schema, owned.sessionId, (harness) => digestSession(harness))));
    }
    return lines.length === 0 ? `Task ${taskId} of ${key} has no planner or builder session yet.` : lines.join("\n");
  };
  const events = new PostgresEventStore(options.pool, options.schema);
  const router = new SandboxRouter({
    provider: options.sandboxes,
    pool: options.sandboxPool,
    idleMs: options.sandboxIdleMs ?? 10 * 60_000,
    ...(options.log === undefined ? {} : { onLog: (text: string) => options.log?.(text) }),
  });
  const deps: RoleDeps = {
    models: options.models,
    model: options.model,
    ...(options.smallModel === undefined ? {} : { smallModel: options.smallModel }),
    rules: options.rules,
    policy: options.policy,
    objects: options.objects,
    router,
    configs: options.configs ?? new PostgresConfigRegistry(options.pool, options.configsSchema ?? options.schema),
    memory: new PostgresMemoryStore(options.pool, options.schema),
    events,
    sessions: WELL_KNOWN_SESSIONS,
    ...(options.holdout === undefined ? {} : { holdout: options.holdout }),
    ...(options.verdicts === undefined ? {} : { verdicts: options.verdicts }),
    ...(options.formicaRepo === undefined ? {} : { formicaRepo: options.formicaRepo }),
    ...(options.appLogin === undefined ? {} : { appLogin: options.appLogin }),
    ...(options.fixed === undefined ? {} : { fixed: options.fixed }),
    ...(options.github === undefined ? {} : { github: options.github }),
    ...(options.git === undefined ? {} : { git: options.git }),
    ...(options.slack === undefined ? {} : { slack: options.slack }),
    ...(options.selectedExtensions === undefined ? {} : { selectedExtensions: options.selectedExtensions }),
    ...(options.extraExtensions === undefined ? {} : { extraExtensions: options.extraExtensions }),
    ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.log === undefined ? {} : { log: options.log }),
  };
  const workers = new Map<Role, Worker>();
  for (const role of options.roles) {
    workers.set(
      role,
      new Worker({
        pool: options.pool,
        schema: options.schema,
        role: await runtimeFor(role, deps, options.lsp, options.loops === undefined ? undefined : { ...options.loops, innerResults, innerSession }),
        holder: `${options.holder}/${role}`,
        // builder の役割のコードは Meta が自動で merge できるので、guard を入れるかどうかもそのコードが決める。停止スイッチは
        // 役割の外の worker でも確かめ、入っていれば builder の session を開かず、走っている run も手放して止める。
        // triage も止める。guard がツールを拒むだけだと、止めている間に届いたイベントは候補にならないまま ack されて消える。
        // worker が開かなければ、依頼は mailbox に残り、外したあとで処理される。
        ...(role === "builder" || role === "triage" ? { halted: () => (isStopped(options.rules(), "inner") ? "the Inner Loop was stopped by the fixed layer" : undefined) } : {}),
        ...(options.pollMs === undefined ? {} : { pollMs: options.pollMs }),
        ...(options.idleGraceMs === undefined ? {} : { idleGraceMs: options.idleGraceMs }),
        ...(options.leaseTtlMs === undefined ? {} : { leaseTtlMs: options.leaseTtlMs }),
        ...(options.now === undefined ? {} : { now: options.now }),
        ...(options.log === undefined ? {} : { log: options.log }),
      }),
    );
  }
  const inbox =
    options.bus !== undefined && options.roles.includes("triage")
      ? new Inbox({
          bus: options.bus,
          objects: options.objects,
          directory,
          events,
          reactions: events,
          correlations: events,
          policy: options.policy,
          triageSessionId: WELL_KNOWN_SESSIONS.triage,
          pmSessionId: WELL_KNOWN_SESSIONS.pm,
          ciApps: () => options.rules().ci.apps,
          kpis: () => options.rules().kpi,
          ...(options.log === undefined ? {} : { log: options.log }),
        })
      : undefined;
  let sweepAt = 0;
  return {
    workers,
    ...(inbox === undefined ? {} : { inbox }),
    router,
    async tick(context = BACKGROUND_CONTEXT) {
      if (inbox !== undefined) await inbox.pump(20, 10);
      for (const worker of workers.values()) await worker.tick(context);
      const now = (options.now ?? Date.now)();
      if (now - sweepAt > 30_000) {
        sweepAt = now;
        await router.sweep();
      }
    },
    async run(signal) {
      const loops: Promise<void>[] = [...workers.values()].map((worker) => worker.run(signal));
      // SQS や Kubernetes の API が一度落ちても process を終わらせない。誤りを記録し、間を空けて続ける。
      const keepGoing = async (name: string, round: () => Promise<void>, pauseMs: number) => {
        let backoff = 0;
        while (!signal.aborted) {
          try {
            await round();
            backoff = 0;
          } catch (error) {
            backoff = Math.min(backoff === 0 ? 1_000 : backoff * 2, 30_000);
            options.log?.(`${name} failed`, { error: String(error), retryInMs: backoff });
          }
          const wait = backoff > 0 ? backoff : pauseMs;
          if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
        }
      };
      if (inbox !== undefined) loops.push(keepGoing("inbox pump", () => inbox.pump(10, 1_000).then(() => undefined), 0));
      loops.push(keepGoing("sandbox sweep", () => router.sweep().then(() => undefined), 30_000));
      await Promise.all(loops);
    },
    async stop() {
      for (const worker of workers.values()) await worker.stop();
      await router.close(BACKGROUND_CONTEXT);
    },
  };
}
