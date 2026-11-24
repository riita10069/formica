import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  Harness,
  section,
  type AnyTask,
  type Conversation,
  type Extension,
  type ModelRef,
  type Registry,
  type SetTimer,
} from "@earendil-works/pi-durable";
import type {
  ConfigRegistry,
  CorrelationStore,
  EventStore,
  FixedLayerRules,
  Loop,
  MemoryStore,
  ObjectStore,
  ReactionStore,
  Role,
  RoleConfig,
} from "@formica/core";
import type { GitHubClient, SlackClient } from "@formica/connectors";
import type { TrustPolicy } from "@formica/policy";
import type { SandboxRouter } from "@formica/sandbox";
import { createGuardExtension } from "../extensions/guard.ts";
import { createEnvFactory } from "../sandbox-env.ts";
import type { OpenedSession, SessionContext } from "../worker.ts";
import { DEFAULT_CONFIGS } from "./prompts.ts";

/** 役割の実装が使う部品。役割ごとの Pod には、その役割に要るものだけを渡す。 */
/**
 * どの役割の harness にも同じく渡す設定。失敗した run の後ろに入力を溜めたままにせず、モデルの呼び出しの失敗は
 * Pi Durable の retry に任せる。acp-kernel で畳むので、Pi Durable の compaction は context があふれそうなときの
 * 最後の手段にだけ使い、余白は小さく、背景での compaction はしない。
 */
export const HARNESS_SETTINGS = {
  afterFailedRun: "continue",
  retry: { maxRetries: 3 },
  compaction: { enabled: true, reserveTokens: 8_192, backgroundTokens: 0 },
} as const;

export interface RoleDeps {
  readonly models: Models;
  readonly model: ModelRef;
  /** 子の会話やレビューに使う安いモデル。 */
  readonly smallModel?: ModelRef;
  readonly rules: () => FixedLayerRules;
  readonly policy: () => TrustPolicy;
  readonly objects: ObjectStore;
  readonly router: SandboxRouter;
  readonly configs: ConfigRegistry;
  readonly memory?: MemoryStore;
  readonly holdout?: ObjectStore;
  /** 固定層。vision、constitution、rig を読む。どのループの role からも書けない場所に置く。 */
  readonly fixed?: ObjectStore;
  readonly events?: EventStore & CorrelationStore & ReactionStore;
  readonly github?: GitHubClient;
  readonly git?: { readonly baseUrl: string; readonly token: () => Promise<string> };
  readonly slack?: SlackClient;
  /** よく使う session。PM と triage は常駐するので、ID を決めておく。 */
  readonly sessions: { readonly pm: string; readonly triage: string; readonly publisher: string };
  /** Agent の YAML で足した extension。MCP の道具など。 */
  readonly extraExtensions?: readonly Extension[];
  /**
   * Agent の YAML で選んだ extension の名前。選べる extension のうち、ここに無いものは入れない。
   * guard と設定の節と返事の task は、選ばなくても必ず入れる。省けば役割の既定のすべてを入れる。
   */
  readonly selectedExtensions?: readonly string[];
  readonly contextWindow?: number;
  readonly now?: () => number;
  /** Harness の timer。テストで時計を進めるために差し替える。 */
  readonly setTimer?: SetTimer;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

export interface RoleSpec {
  readonly role: Role;
  readonly loop: Loop;
  readonly extensions: readonly Extension[];
  readonly tasks?: readonly AnyTask[];
  readonly defaultMode: "light" | "heavy";
  readonly maxTurns?: number;
  readonly model?: ModelRef;
}

/** Agent の YAML で選べる extension。harness.md の表の道具に当たる。 */
export const SELECTABLE_EXTENSIONS = ["coding", "lsp", "mcp", "subagent", "memory", "context", "review", "ralph", "provision"] as const;

export function selectExtensions(extensions: readonly Extension[], selected: readonly string[] | undefined): Extension[] {
  if (selected === undefined) return [...extensions];
  return extensions.filter((extension) => {
    const name = extension.name.replace(/^formica\./, "");
    return !(SELECTABLE_EXTENSIONS as readonly string[]).includes(name) || selected.includes(name);
  });
}

export interface OpenedRole {
  readonly harness: Harness;
  readonly root: Conversation;
  readonly registry: Registry;
  readonly config: () => RoleConfig;
  refresh(context: Context): Promise<void>;
}

const CONFIG_POLL_MS = 15_000;

/** 有効な設定の版を system prompt の節にする extension。同じ名前で入れ直すと、次の request から新しい版になる。 */
function configExtension(config: RoleConfig): Extension {
  return defineExtension({
    name: "formica.config",
    sections: [
      section("role", () => config.instructions),
      ...config.skills.map((skill) => section(`skill-${skill.name}`, () => skill.text)),
    ],
  });
}

/**
 * 役割の Harness を開く。registry はこの session のもので、返事の task、役割の extension、設定の節、最後に guard を入れる。
 * Outer Loop が設定の新しい版を有効にすると、refresh が registry の設定の節を入れ替える。再起動はしない。
 */
export async function openRole(session: SessionContext, deps: RoleDeps, spec: RoleSpec, context: Context): Promise<OpenedRole> {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "formica.remote", tasks: [session.replyTask, ...(spec.tasks ?? [])] }));
  for (const extension of selectExtensions([...spec.extensions, ...(deps.extraExtensions ?? [])], deps.selectedExtensions)) registry.install(extension);
  let current = (await deps.configs.active(spec.role)) ?? undefined;
  let config = current?.data ?? DEFAULT_CONFIGS[spec.role];
  registry.install(configExtension(config));
  registry.install(createGuardExtension({ role: spec.role, loop: spec.loop, policy: deps.policy, rules: deps.rules }));
  const harness = await Harness.open(
    session.storage,
    {
      models: deps.models,
      registry,
      onWake: session.onWake,
      env: createEnvFactory({
        router: deps.router,
        objects: deps.objects,
        sessionId: session.sessionId,
        defaultMode: spec.defaultMode,
        labels: { "formica.dev/role": spec.role },
        ...(deps.log === undefined ? {} : { log: (m: string) => deps.log?.(m, { sessionId: session.sessionId }) }),
      }),
      settings: HARNESS_SETTINGS,
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.setTimer === undefined ? {} : { setTimer: deps.setTimer }),
    },
    context,
  );
  const root = await harness.root(context, {
    agent: { model: spec.model ?? deps.model, ...(spec.maxTurns === undefined ? {} : { maxTurns: spec.maxTurns }) },
  });
  let checkedAt = 0;
  return {
    harness,
    root,
    registry,
    config: () => config,
    async refresh() {
      const now = (deps.now ?? Date.now)();
      if (now - checkedAt < CONFIG_POLL_MS) return;
      checkedAt = now;
      const active = await deps.configs.active(spec.role);
      if (active === undefined || active.version === current?.version) return;
      current = active;
      config = active.data;
      registry.install(configExtension(config));
      deps.log?.("installed a new configuration", { role: spec.role, version: active.version });
    },
  };
}

/** OpenedRole を worker が扱う OpenedSession にする。 */
export function asSession(opened: OpenedRole, extra: Partial<OpenedSession> = {}): OpenedSession {
  return {
    harness: opened.harness,
    conversationFor: () => Promise.resolve(opened.root.id),
    abort: (_reason, context) => opened.root.abort(context, { background: true }),
    refresh: (context) => opened.refresh(context),
    ...extra,
  };
}

export { BACKGROUND_CONTEXT };
