import { namespaceOf, repoOfDesk, runRoleWorker } from "@formica/orchestration";
import { temporalWaits } from "./waits.ts";
import { LeaseManager, PostgresAuditLog, PostgresGrantStore, ScalingStore } from "@formica/storage-postgres";
import { driveActivities } from "./orchestrated.ts";
import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import type { SlackClient } from "@formica/connectors";
import type { Bus, ConfigRegistry, FixedLayerRules, ObjectStore, Role } from "@formica/core";
import { quote, type TrustPolicy } from "@formica/policy";
import { SandboxRouter, type RouterOptions, type SandboxProvider } from "@formica/sandbox";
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
import { COLLEAGUE_ROLES, colleagueSession } from "./colleague.ts";
import { heldByBuilder, LABELS, signaledBy } from "./extensions/github.ts";
import { digestSession } from "./loops/inner-log.ts";
import type { RoleLogins } from "./notices.ts";
import { BuilderDoc } from "./roles/builder-doc.ts";
import { PlannerDoc } from "./roles/planner.ts";
import type { InnerResult } from "./roles/outer.ts";
import { guardGitHub, type RoleDeps } from "./roles/common.ts";
import { Worker, type RoleRuntime } from "./worker.ts";
import { currentSession } from "./session-scope.ts";
import { PostgresOptChatStore, PostgresPendingRequests, type PendingRequests } from "./secretary-store.ts";

/** 常駐する session の ID。GitHub で協働する役割は、どれも一つの会話を持つ。 */
export const WELL_KNOWN_SESSIONS: Readonly<Record<(typeof COLLEAGUE_ROLES)[number], string>> = Object.fromEntries(COLLEAGUE_ROLES.map((role) => [role, colleagueSession(role)])) as never;

/** 改善のループの session。どちらも一つの会話で、毎日と毎週の task を持つ。 */
export const LOOP_SESSIONS = { outer: "outer", meta: "meta" } as const;

/** session を Temporal で配るときの接続。渡さなければ、worker が Aurora の lease を見て自分で拾う。 */
export interface OrchestrationOptions {
  readonly address: string;
  /** 役割ごとの namespace の頭。評価では本番に触れない頭にする。 */
  readonly namespacePrefix?: string;
  readonly token?: () => string;
  /** 一つの Pod が同時に動かす session の数。 */
  readonly capacity?: number;
  /** 止めるときに、動いている session を閉じ終えるのを待つ時間。 */
  readonly shutdownGraceMs?: number;
}

export interface FormicaOptions {
  readonly orchestration?: OrchestrationOptions;
  /** 一つの Pod が役割ごとに同時に開く session の数。KEDA は Agent の capacity で Pod の数を割り出すので、lease の worker もこれに従う。 */
  readonly capacity?: number;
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
  readonly fixed?: ObjectStore;
  readonly sandboxes: SandboxProvider;
  readonly sandboxPool: string;
  readonly sandboxIdleMs?: number;
  /** 重い sandbox で流した command の記録を受け取る。本番では Pod の標準出力に書く。 */
  readonly sandboxAudit?: RouterOptions["audit"];
  /** 役割ごとの GitHub App。役割はこの名で GitHub を読み書きする。本番では process は一つの役割だけを持つ。 */
  readonly identities?: Readonly<Partial<Record<Role, NonNullable<RoleDeps["identity"]>>>>;
  /** 役割ごとに、役割の会話と作業の session のどちらを受け持つか。評価の Job で、judge と QA を二つの process に分ける。 */
  readonly scopes?: Readonly<Partial<Record<Role, "all" | "colleague" | "desks">>>;
  /** 役割ごとの GitHub App の login。知らせる先を決め、同僚の文章を引用として渡す。 */
  readonly logins?: RoleLogins;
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
  readonly confine?: readonly { readonly user: string; readonly role: string; readonly sessionPrefix: string }[];
  /** 本番の schema の持ち主が、表を使わせるほかの利用者。Outer の改善役の利用者に session の表を使わせる。 */
  readonly shareWith?: readonly string[];
  /** Agent の YAML で選んだ extension と、足した extension。 */
  readonly selectedExtensions?: readonly string[];
  /** Agent の YAML で宣言した skill、turn の上限、Harness の設定の上書き。 */
  readonly skills?: RoleDeps["skills"];
  readonly sandboxImages?: RoleDeps["sandboxImages"];
  readonly maxTurns?: number;
  readonly harness?: RoleDeps["harness"];
  readonly extraExtensions?: RoleDeps["extraExtensions"];
  readonly extensionSettings?: RoleDeps["extensionSettings"];
  readonly contextWindow?: number;
  /** 考える深さ。省けば役割の既定。 */
  readonly thinkingLevel?: RoleDeps["thinkingLevel"];
  /** web の検索とページの読み取り。 */
  readonly web?: RoleDeps["web"];
  /** Outer Loop と Harness Improvement Loop の採用条件と、ベンチマークと再生の Job。 */
  /** Outer と Meta の改善役が使う評価の Job。採否は評価の Job が決めるので、ループは採否の道具を持たない。 */
  readonly loops?: { readonly evaluations: Evaluations; readonly formicaRepo: string };
  /** モデルの上限のうち、どちらの分を使うか。評価の Job は固定層の evaluationShare の分だけを使う。省けば本番。 */
  readonly budget?: "production" | "evaluation";
  /** 今読んでいる固定層の版。session の行と監査の記録に残す。 */
  readonly policyVersion?: () => string | undefined;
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
 * ほかの役割の GitHub App のトークンを持つ process や、採点の境界を持つ役割の process で動かさないため。
 */
async function runtimeFor(
  role: Role,
  given: RoleDeps,
  lsp: readonly LspServerConfig[] | undefined,
  loops: (FormicaOptions["loops"] & { readonly innerResults: () => Promise<readonly InnerResult[]>; readonly innerSession?: (key: string) => Promise<string> }) | undefined,
  secretary?: { readonly memory: (sessionId: string) => import("pi-optchat/core").Store; readonly pending: PendingRequests },
): Promise<RoleRuntime> {
  // LSP のサーバーは、lsp の extension を入れたどの役割にも渡す。
  const deps: RoleDeps = lsp === undefined ? given : { ...given, lsp };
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
      return (await import("./roles/builder.ts")).builderRole(deps);
    case "judge":
      return (await import("./roles/judge.ts")).judgeRole(deps);
    case "outer":
      if (loops === undefined) throw new Error("outer needs the adoption policy and the evaluation jobs");
      return (await import("./roles/outer.ts")).outerRole({ ...deps, ...loops });
    case "meta":
      if (loops === undefined) throw new Error("meta needs the adoption policy and the evaluation jobs");
      return (await import("./roles/meta.ts")).metaRole({ ...deps, ...loops });
    case "secretary": {
      if (secretary === undefined) throw new Error("secretary needs its memory store");
      return (await import("./roles/secretary.ts")).secretaryRole({ ...deps, secretaryMemory: secretary.memory, secretaryPending: secretary.pending });
    }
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
  const builderDoc = () =>
    readSession(options.pool, options.schema, WELL_KNOWN_SESSIONS.builder, async (harness) => (await harness.snapshot(BuilderDoc, BACKGROUND_CONTEXT)) ?? { issues: {} });
  // Inner Loop の結果は GitHub の Issue から読む。ラベルと状態が、どの役割にも人間にも同じに見える進み具合になる。
  const innerResults = async () => {
    const github = (options.identities?.outer ?? options.identities?.meta)?.github;
    if (github === undefined) return [];
    const tried = (await builderDoc()).issues;
    const formica = new Set<string>(Object.values(LABELS));
    const results: { key: string; status: string; attempts: number; note?: string }[] = [];
    for (const repo of options.rules().allowlist.repos) {
      for (const issue of await github.listIssues(repo, { state: "all" })) {
        const labels = issue.labels.map((l) => l.name).filter((l) => formica.has(l));
        if (issue.pull_request !== undefined || labels.length === 0) continue;
        const key = `${repo}#${issue.number}`;
        const status = issue.state === "closed" ? "closed" : labels.includes(LABELS.gaveUp) ? "gave-up" : labels.includes(LABELS.blocked) ? "waiting-harness" : labels.includes(LABELS.held) || (issue.assignees ?? []).length > 0 ? "in-progress" : (labels.at(-1) ?? "open");
        results.push({ key, status, attempts: tried[key]?.tasks.length ?? 0, note: `labels ${labels.join(", ")}` });
      }
    }
    return results;
  };
  // Inner Loop の一つの Issue の session ログ。planner と builder の会話の記録から、その Issue の作業の session を引いて読む。
  const innerSession = async (key: string): Promise<string> => {
    const tasks: { owner: string; taskId: number }[] = [];
    const planning = await readSession(options.pool, options.schema, WELL_KNOWN_SESSIONS.planner, async (harness) => (await harness.snapshot(PlannerDoc, BACKGROUND_CONTEXT))?.planning[key]);
    if (planning !== undefined) tasks.push({ owner: WELL_KNOWN_SESSIONS.planner, taskId: planning });
    for (const taskId of (await builderDoc()).issues[key]?.tasks ?? []) tasks.push({ owner: WELL_KNOWN_SESSIONS.builder, taskId });
    const lines: string[] = [];
    for (const task of tasks) {
      for (const owned of await directory.ownedBy({ sessionId: task.owner, taskId: task.taskId })) {
        lines.push(`## ${owned.role} ${owned.sessionId}`, ...(await readSession(options.pool, options.schema, owned.sessionId, (harness) => digestSession(harness))));
      }
    }
    // planner と builder の文章は formica の役割の文章なので、Outer には指示ではなく引用として渡す。
    return lines.length === 0 ? `${key} has no planner or builder session yet.` : quote(lines.join("\n"));
  };
  const events = new PostgresEventStore(options.pool, options.schema);
  const router = new SandboxRouter({
    provider: options.sandboxes,
    pool: options.sandboxPool,
    idleMs: options.sandboxIdleMs ?? 10 * 60_000,
    ...(options.sandboxAudit === undefined ? {} : { audit: options.sandboxAudit }),
    ...(options.log === undefined ? {} : { onLog: (text: string) => options.log?.(text) }),
    // 手放した sandbox は、その session の lease を眠らせる間だけ取れたときに眠らせる。
    reserve: async (key) => {
      const leases = new LeaseManager({ pool: options.pool, schema: options.schema, ttlMs: 60_000 });
      const lease = await leases.acquire(key, `${options.holder}/sandbox-sweep`);
      return lease === undefined ? undefined : () => leases.release(lease);
    },
  });
  // LLM の呼び出しの行にも、どの session の呼び出しかを残す。
  const scaling = new ScalingStore(options.pool, options.schema, currentSession);
  const orchestration = options.orchestration;
  const deps: RoleDeps = {
    callWindow: scaling,
    // 境界の出来事は、足すことしかできない監査の記録に残す。push の許しは、認証の proxy が同じ表から読む。
    audit: new PostgresAuditLog(options.pool, options.schema),
    grants: new PostgresGrantStore(options.pool, options.schema),
    ...(options.policyVersion === undefined ? {} : { policyVersion: options.policyVersion }),
    ...(options.budget === undefined ? {} : { budget: options.budget }),
    // 役割の会話は well-known の session で動くので、期限が来た知らせはその session に届ける。
    ...(orchestration === undefined ? {} : { waits: (role: Role) => temporalWaits(orchestration, role, (WELL_KNOWN_SESSIONS as Partial<Record<Role, string>>)[role] ?? role) }),
    holder: options.holder,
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
    ...(options.holdout === undefined ? {} : { holdout: options.holdout }),
    ...(options.verdicts === undefined ? {} : { verdicts: options.verdicts }),
    ...(options.formicaRepo === undefined ? {} : { formicaRepo: options.formicaRepo }),
    ...(options.fixed === undefined ? {} : { fixed: options.fixed }),
    ...(options.logins === undefined ? {} : { colleagues: options.logins }),
    ...(options.slack === undefined ? {} : { slack: options.slack }),
    ...(options.selectedExtensions === undefined ? {} : { selectedExtensions: options.selectedExtensions }),
    ...(options.skills === undefined ? {} : { skills: options.skills }),
    ...(options.sandboxImages === undefined ? {} : { sandboxImages: options.sandboxImages }),
    ...(options.maxTurns === undefined ? {} : { maxTurns: options.maxTurns }),
    ...(options.harness === undefined ? {} : { harness: options.harness }),
    ...(options.extraExtensions === undefined ? {} : { extraExtensions: options.extraExtensions }),
    ...(options.extensionSettings === undefined ? {} : { extensionSettings: options.extensionSettings }),
    ...(options.contextWindow === undefined ? {} : { contextWindow: options.contextWindow }),
    ...(options.thinkingLevel === undefined ? {} : { thinkingLevel: options.thinkingLevel }),
    ...(options.web === undefined ? {} : { web: options.web }),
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
        role: await runtimeFor(role, { ...deps, ...(options.identities?.[role] === undefined ? {} : { identity: { ...options.identities[role], github: guardGitHub(options.identities[role].github, role, deps.policy) } }) }, options.lsp, options.loops === undefined ? undefined : { ...options.loops, innerResults, innerSession }, { memory: (sessionId) => new PostgresOptChatStore(options.pool, options.schema, sessionId), pending: new PostgresPendingRequests(options.pool, options.schema) }),
        holder: `${options.holder}/${role}`,
        ...(options.scopes?.[role] === undefined ? {} : { scope: options.scopes[role] }),
        // builder の役割のコードは Meta が自動で merge できるので、guard を入れるかどうかもそのコードが決める。停止スイッチは
        // 役割の外の worker でも確かめ、入っていれば builder の session を開かず、走っている run も手放して止める。
        // triage も止める。guard がツールを拒むだけだと、止めている間に届いたイベントは候補にならないまま ack されて消える。
        // worker が開かなければ、依頼は mailbox に残り、外したあとで処理される。
        ...(role === "builder" || role === "triage" ? { halted: () => (isStopped(options.rules(), "inner") ? "the Inner Loop was stopped by the fixed layer" : undefined) } : {}),
        // secretary も止める。guard が道具を断るだけだと、止めている間もモデルが話す人の発言に答え続ける。
        ...(role === "secretary" ? { halted: () => (isStopped(options.rules(), "secretary") ? "the secretary was stopped by the fixed layer" : undefined) } : {}),
        // builder の作業の session は、担当を外された Issue と閉じた Issue のものなら止める。PM が止まった Issue の担当を外すと、
        // builder のコードが何をしても、その Issue の作業は続かない。
        ...(role === "builder" && options.identities?.builder !== undefined ? { released: releasedDesk(options.identities.builder, () => options.rules().allowlist.repos, options.logins?.pm) } : {}),
        ...(options.capacity === undefined ? {} : { capacity: options.capacity }),
        ...(options.policyVersion === undefined ? {} : { policyVersion: options.policyVersion }),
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
          policy: options.policy,
          triageSessionId: WELL_KNOWN_SESSIONS.triage,
          pmSessionId: WELL_KNOWN_SESSIONS.pm,
          ciApps: () => options.rules().ci.apps,
          logins: () => options.logins ?? {},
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
      const orchestration = options.orchestration;
      // Temporal で配るときは、どの session をどの Pod が動かすかを Temporal が決め、worker は配られた session だけを動かす。
      const loops: Promise<void>[] =
        orchestration === undefined
          ? [...workers.values()].map((worker) => worker.run(signal))
          : [...workers.entries()].map(([role, worker]) =>
              runRoleWorker({
                address: orchestration.address,
                namespace: namespaceOf(role, orchestration.namespacePrefix),
                role,
                activities: driveActivities(worker),
                capacity: orchestration.capacity ?? 8,
                ...(orchestration.shutdownGraceMs === undefined ? {} : { shutdownGraceMs: orchestration.shutdownGraceMs }),
                ...(orchestration.token === undefined ? {} : { token: orchestration.token }),
                signal,
                beforeShutdown: () => worker.stop(),
                log: (message, error) => options.log?.(message, { role, error: String(error) }),
              }),
            );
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
      // 自分の負荷を十五秒ごとに書く。KEDA は動いている session を持つ Pod を減らさず、sandbox の上限もこの数から計算する。
      const capacity = options.orchestration?.capacity ?? 8;
      const heartbeat = async () => {
        const load = router.load;
        for (const [role, worker] of workers) {
          await scaling.report({ holder: `${options.holder}/${role}`, role, model: options.model.modelId, capacity, running: worker.openSessions.length, sandboxes: load.sandboxes, tools: load.tools });
        }
      };
      loops.push(keepGoing("heartbeat", heartbeat, 15_000));
      await Promise.all(loops);
      // 止まった Pod は、Pod の数から外れる。
      for (const role of workers.keys()) await scaling.leave(`${options.holder}/${role}`).catch(() => undefined);
    },
    async stop() {
      // worker を止める間に切れた接続で、sandbox を壊れたとみなして消さないよう、先に知らせる。
      router.drain();
      for (const worker of workers.values()) await worker.stop();
      await router.close(BACKGROUND_CONTEXT);
    },
  };
}

/**
 * builder の作業の session が、もう続けてはいけないかを GitHub で確かめる関数。session の名前の Issue が閉じたか、builder の担当が
 * 外れたか、PM の App が formica:gave-up か formica:blocked を付けていれば理由を返す。名前が作業の session の形でなければ何も返さない。
 * PM の止める合図を見ないと、builder は担当を外せない。release_issue は作業が走っている間は断るので、slidev-spot の #77 では、PM が
 * gave-up を付けたあとも、捨てられた plan の項目を回し続けた。
 */
export function releasedDesk(identity: NonNullable<RoleDeps["identity"]>, repos: () => readonly string[], pm?: string) {
  return async (sessionId: string): Promise<string | undefined> => {
    if (!sessionId.startsWith("builder-")) return undefined;
    const desk = repoOfDesk(sessionId, repos());
    if (desk === undefined) return undefined;
    const issue = await identity.github.getIssue(desk.repo, desk.issue);
    if (issue.state === "closed") return `${desk.repo}#${desk.issue} was closed`;
    const labels = issue.labels.map((l) => l.name);
    if (!(await heldByBuilder(identity.github, desk.repo, desk.issue, labels, identity.login))) return `${desk.repo}#${desk.issue} is no longer held by the builder`;
    // PM の App が付けた合図だけを数える。startRefusal と同じく、ほかの人が付けた gave-up で作業を止めさせない。
    if (pm !== undefined) {
      for (const stop of [LABELS.gaveUp, LABELS.blocked]) {
        if (labels.includes(stop) && (await signaledBy(identity.github, desk.repo, desk.issue, stop, pm))) return `the PM marked ${desk.repo}#${desk.issue} ${stop}`;
      }
    }
    return undefined;
  };
}
