import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Observe } from "../observe.ts";
import type { ModelThinkingLevel, Models } from "@earendil-works/pi-ai";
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
  WebFetcher,
  WebSearch,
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
import { modelLimitsFor, parseRigManifest, textOf, type AuditSink, type RigManifest } from "@formica/core";
import type { GitHubClient, SlackClient } from "@formica/connectors";
import type { TrustPolicy } from "@formica/policy";
import type { SandboxRouter } from "@formica/sandbox";
import { createGitHubExtension, type GitHubExtensionOptions } from "../extensions/github.ts";
import { createGuardExtension, type GuardOptions } from "../extensions/guard.ts";
import { createSteadyExtension } from "../extensions/steady.ts";
import { createBudgetExtension, createRateExtension, type CallWindow } from "../extensions/rate.ts";
import { createTenetsExtension, productTenetsKey } from "../extensions/tenets.ts";
import { createPruneExtension } from "../extensions/prune.ts";
import { createRulesExtension, loadRules, type Rule } from "../extensions/rules.ts";
import { createWebExtension } from "../extensions/web.ts";
import { CodingExtension } from "../extensions/coding.ts";
import { createTodoExtension } from "../extensions/todo.ts";
import { createBrowserExtension } from "../extensions/browser.ts";
import { createContextExtension } from "../extensions/context.ts";
import type { LspServerConfig } from "../extensions/lsp.ts";
import { createReviewExtension } from "../extensions/review.ts";
import { createSubagentExtension } from "../extensions/subagent.ts";
import { archiveStoppedWorkspace } from "../evidence.ts";
import { ProvisionExtension } from "../sandbox-env.ts";
import { createEnvFactory } from "../sandbox-env.ts";
import type { OpenedSession, SessionContext } from "../worker.ts";
import { DEFAULT_CONFIGS } from "./prompts.ts";
import { loadSkills, type Skill } from "../skills.ts";
import type { Waits } from "../waits.ts";
import type { ExtensionSettings } from "../config.ts";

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
  // 常駐の役割は 15 分ごとに見回り、作業の session も CI やレビューを待って間が空く。provider の prompt cache が既定の 5 分で
  // 切れると、何か月も続く会話の頭から毎回読み直すことになるので、長く残す。
  stream: { cacheRetention: "long" },
} as const;

/**
 * 役割ごとの考える深さの既定。Pi Durable の既定は off で、何も渡さないとどの役割も考えずに答える。コードを書き、計画を立て、
 * 採点し、改善を選ぶ役割は深く考えさせる。受け付けと進み具合の確認と scenario 書きは、それより浅くてよい。
 * Agent の YAML の thinkingLevel で役割ごとに上書きできる。
 */
export const DEFAULT_THINKING: Readonly<Record<Role, ModelThinkingLevel>> = {
  triage: "medium",
  pm: "medium",
  qa: "medium",
  planner: "high",
  builder: "high",
  judge: "high",
  outer: "high",
  meta: "high",
  secretary: "medium",
};

export interface RoleDeps {
  readonly models: Models;
  /** triage が本番の障害と AWS のセキュリティの finding を読む口。無ければその道具は入らない。 */
  readonly observe?: Observe;
  readonly model: ModelRef;
  /** web の検索とページの読み取り。本番は AgentCore Web Search と AgentCore Browser。 */
  readonly web?: { readonly search?: WebSearch; readonly fetch?: WebFetcher };
  /** 考える深さ。省けば DEFAULT_THINKING の役割の既定。 */
  readonly thinkingLevel?: ModelThinkingLevel;
  /** 子の会話やレビューに使う安いモデル。 */
  readonly smallModel?: ModelRef;
  readonly rules: () => FixedLayerRules;
  readonly policy: () => TrustPolicy;
  readonly objects: ObjectStore;
  readonly router: SandboxRouter;
  readonly configs: ConfigRegistry;
  readonly memory?: MemoryStore;
  readonly holdout?: ObjectStore;
  /** formica 自身のリポジトリ。Meta の改善役が PR を出す先で、ruleset は採点する Job の status なしには merge させない。 */
  readonly formicaRepo?: string;
    /** 採点する process が自分で開いた QA だけが true。採点用の置き場に書ける。 */
  readonly scoringQa?: boolean;
  /** 評価の Job で、judge の判定を残す置き場。採点する process だけが書ける。 */
  readonly verdicts?: ObjectStore;
  /** 固定層。vision、constitution、rig を読む。どのループの role からも書けない場所に置く。 */
  readonly fixed?: ObjectStore;
  readonly events?: EventStore & CorrelationStore & ReactionStore;
  /**
   * この役割の GitHub App。役割は自分の App の名で GitHub を読み書きする。どの役割が書いたかは login で分かる。
   * git は harness 側で clone と push をするための接続で、トークンは sandbox に入れない。
   */
  readonly identity?: { readonly login: string; readonly github: GitHubClient; readonly git: { readonly baseUrl: string; readonly token: () => Promise<string> } };
  /** 同僚の役割の App の login。書いた文章を引用として渡し、judge にレビューを頼むときに名指す。 */
  readonly colleagues?: Readonly<Partial<Record<Role, string>>>;
  readonly slack?: SlackClient;
  /** sandbox で動かす LSP サーバー。lsp の extension を入れた役割が使う。 */
  readonly lsp?: readonly LspServerConfig[];
  /** Agent の YAML で足した extension。MCP の道具など。 */
  readonly extraExtensions?: readonly Extension[];
  /** LLM の呼び出しの窓。渡せば、どの役割の呼び出しも固定層の上限に収める。 */
  readonly callWindow?: CallWindow;
  /** 窓の上限のうち、本番と評価のどちらの分を使うか。省けば本番。 */
  readonly budget?: "production" | "evaluation";
  /** Pod の名前。LLM の呼び出しの記録に残す。 */
  readonly holder?: string;
  /** 足すことしかできない監査の記録。guard の判定と、builder の push の許しを残す。 */
  readonly audit?: AuditSink;
  /** 作業に結び付けた push の許し。builder は Issue を持ったときに足し、手放したときに終える。認証の proxy はこれを見て push を通す。 */
  readonly grants?: PushGrants;
  /** 今読んでいる固定層の版。監査の記録の行に残す。 */
  readonly policyVersion?: () => string | undefined;
  /**
   * Agent の YAML で選んだ extension の名前。選べる extension のうち、ここに無いものは入れない。
   * guard と設定の節と返事の task は、選ばなくても必ず入れる。省けば役割の既定のすべてを入れる。
   */
  readonly selectedExtensions?: readonly string[];
  /**
   * Agent の YAML で宣言した skill。どの会話の system prompt にも、Outer Loop の設定の版の skill より前に置く。
   * 省けば役割の既定の skill を読む。
   */
  readonly skills?: readonly Skill[];
  /** sandbox の pool ごとのイメージ。builder は commit の来歴に、確かめた sandbox のイメージを残す。 */
  readonly sandboxImages?: Readonly<Record<string, string>>;
  /** 期限付きの待ち。Temporal につながる process でだけ渡す。役割を渡すと、その役割の namespace と session で待つ。 */
  readonly waits?: (role: Role) => Waits;
  /** Agent の YAML で決めた、会話ごとの turn の上限。省けば会話ごとの既定。 */
  readonly maxTurns?: number;
  /** Agent の YAML で上書きした Pi Durable の Harness の設定。省いたものは HARNESS_SETTINGS の値。 */
  readonly harness?: HarnessOverrides;
  /** Agent の YAML で替えた extension の中の設定。省いたものは extension の既定。 */
  readonly extensionSettings?: ExtensionSettings;
  readonly contextWindow?: number;
  readonly now?: () => number;
  /** Harness の timer。テストで時計を進めるために差し替える。 */
  readonly setTimer?: SetTimer;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}

/** builder が書く push の許し。PostgresGrantStore の一部で、テストでは手元の偽物に替える。 */
export interface PushGrants {
  grant(input: { readonly sessionId: string; readonly role: string; readonly repo: string; readonly refPrefixes: readonly string[]; readonly ttlMs: number }): Promise<void>;
  end(input: { readonly sessionId: string; readonly repo?: string; readonly refPrefix?: string }): Promise<number>;
}

export interface RoleSpec {
  readonly role: Role;
  readonly loop: Loop;
  readonly extensions: readonly Extension[];
  readonly tasks?: readonly AnyTask[];
  readonly defaultMode: "light" | "heavy";
  readonly maxTurns?: number;
  readonly model?: ModelRef;
  /**
   * 設定の版の代わりに使う指示。planner、QA、builder、judge の役割の会話は、GitHub で仕事を見つける同僚としての指示で動き、
   * 設定の版の指示は作業の session で使う。
   */
  readonly instructions?: string;
  /** false なら Pi Durable の compaction を切る。secretary は OptChat の要約で畳むので、Pi の compaction と重ねない。 */
  readonly compaction?: false;
  /** Harness を開いたあとで、会話につなぐもの。secretary の OptChat の記憶。返した関数は session を手放すときに呼ぶ。 */
  readonly attach?: (harness: Harness, context: Context) => () => void;
}

/** Agent の YAML で選べる extension。harness.md の表の道具に当たる。 */
export const SELECTABLE_EXTENSIONS = ["coding", "lsp", "mcp", "subagent", "memory", "context", "review", "ralph", "provision", "web", "prune", "rules", "todo", "browser"] as const;

/**
 * web で調べる役割。計画を立て、コードを書き、改善を選ぶ役割は、今の文書や版を確かめる。triage は外の文章に最初に触れる役割なので
 * 渡さず、judge と QA は採点と scenario が外の情報で揺れないよう渡さない。
 */
export const WEB_ROLES: readonly Role[] = ["pm", "planner", "builder", "outer", "meta", "secretary"];

/**
 * 役割のコードが、どれかの会話で入れる選べる extension。Agent の YAML で外せるのはこれで、prune、rules、mcp はどの役割にも入る。
 * web は WEB_ROLES の役割に入る。
 */
export const ROLE_EXTENSIONS: Readonly<Record<Role, readonly string[]>> = {
  triage: ["context"],
  pm: ["context"],
  qa: [],
  planner: ["context"],
  builder: ["coding", "todo", "provision", "browser", "lsp", "review", "subagent", "memory", "context", "ralph"],
  judge: ["browser"],
  outer: ["context"],
  meta: ["coding", "todo", "provision", "context", "review"],
  secretary: [],
};

/**
 * 役割のコードに無くても、Agent の YAML に書けばその役割のどの会話にも足せる extension。どれも sandbox と固定層の決まりのほかに
 * 頼るものが無い。ralph と memory は builder の run と覚え書きの置き場に、web は proxy と token の配り方に結び付くので足せない。
 * lsp と memory のコードは Meta が自動で merge できる builder だけのファイルなので、ほかの役割の process では読み込まない。
 */
export const ADDABLE_EXTENSIONS = ["coding", "todo", "provision", "browser", "review", "subagent", "context"] as const;

/** どの役割にも入る、選べる extension。 */
const EVERY_ROLE_EXTENSIONS = ["prune", "rules", "mcp"];

/** 重い sandbox が無いと動かない extension。provision は重い sandbox を取り、browser は sandbox の中で Chromium を動かす。 */
const HEAVY_EXTENSIONS = ["provision", "browser"];

/**
 * Agent の YAML が選んだ extension のうち、この役割に入れられないもの。harness はこれがあれば起動しない。heavySandbox は、この
 * process が重い sandbox を取れるか。取れない役割に provision と browser を足すと、道具は見えても呼ぶたびに落ちる。
 */
export function unsupportedExtensions(role: Role, selected: readonly string[] | undefined, heavySandbox = true): string[] {
  const allowed = new Set<string>([...ROLE_EXTENSIONS[role], ...ADDABLE_EXTENSIONS, ...EVERY_ROLE_EXTENSIONS, ...(WEB_ROLES.includes(role) ? ["web"] : [])]);
  // secretary の会話は OptChat が畳むので、acp-kernel で畳む context は重ねられない。
  if (role === "secretary") allowed.delete("context");
  return (selected ?? []).filter((name) => !allowed.has(name) || (!heavySandbox && HEAVY_EXTENSIONS.includes(name) && !ROLE_EXTENSIONS[role].includes(name)));
}

/**
 * Agent の YAML の宣言のうち、黙って捨てられるもの。MCP のサーバーは mcp の extension を、LSP のサーバーは builder の lsp の
 * extension を選んだときだけ使う。harness はこれがあれば起動しない。
 */
export function droppedDeclarations(agent: {
  readonly role: Role;
  readonly extensions?: readonly string[];
  readonly mcp?: readonly unknown[];
  readonly lsp?: readonly unknown[];
  readonly extensionSettings?: ExtensionSettings;
}): string[] {
  const chosen = (name: string) => agent.extensions === undefined || agent.extensions.includes(name);
  const dropped: string[] = [];
  // extension の中の設定も、その extension が役割に入るときだけ効く。prune と rules と steady はどの役割にも入り、todo は役割の
  // コードか YAML で入る。ralph は builder の作業の session にしか無い。
  const present = (name: string) =>
    name === "steady" ||
    (chosen(name) && (EVERY_ROLE_EXTENSIONS.includes(name) || ROLE_EXTENSIONS[agent.role].includes(name) || ((ADDABLE_EXTENSIONS as readonly string[]).includes(name) && agent.extensions?.includes(name) === true)));
  for (const name of Object.keys(agent.extensionSettings ?? {})) {
    if (!present(name)) dropped.push(`${name} settings, but the ${agent.role} role runs without the ${name} extension`);
  }
  if ((agent.mcp ?? []).length > 0 && !chosen("mcp")) dropped.push("mcp servers without the mcp extension");
  if ((agent.lsp ?? []).length > 0 && (agent.role !== "builder" || !chosen("lsp"))) dropped.push(agent.role === "builder" ? "lsp servers without the lsp extension" : `lsp servers on the ${agent.role} role, which has no lsp extension`);
  return dropped;
}

/**
 * 足した extension のうち、固定層の信頼ポリシーがこの役割にどの道具も許さないもの。足しても呼ぶたびに guard が断るので、
 * openRole はこれがあれば会話を開かない。どの道具をどの役割に許すかは人間が固定層で決め、Agent の YAML は広げられない。
 */
export function policyRefusedExtensions(extensions: readonly Extension[], policy: Pick<TrustPolicy, "authorizeTool">, role: Role, loop: Loop): string[] {
  return extensions
    .filter((extension) => {
      const tools = (extension.tools ?? []).map((tool) => tool.name);
      return tools.length > 0 && tools.every((tool) => !policy.authorizeTool({ role, tool, loop, stopped: false }).allowed);
    })
    .map((extension) => extension.name.replace(/^formica\./, ""));
}

/** 役割のコードに無く、Agent の YAML が足した extension を作る。 */
export function addedExtensions(deps: RoleDeps, role: Role): Extension[] {
  const smallModel = deps.smallModel === undefined ? {} : { model: deps.smallModel };
  const make: Record<(typeof ADDABLE_EXTENSIONS)[number], () => Extension> = {
    coding: () => CodingExtension,
    todo: () => createTodoExtension(deps.extensionSettings?.todo),
    provision: () => ProvisionExtension,
    browser: () => createBrowserExtension(),
    review: () => createReviewExtension(smallModel),
    subagent: () => createSubagentExtension(smallModel),
    context: () => createContextExtension({ contextWindow: deps.contextWindow ?? 200_000 }),
  };
  return (deps.selectedExtensions ?? [])
    .filter((name): name is (typeof ADDABLE_EXTENSIONS)[number] => (ADDABLE_EXTENSIONS as readonly string[]).includes(name) && !ROLE_EXTENSIONS[role].includes(name))
    .map((name) => make[name]());
}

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
  /** RoleSpec の attach が返した、つなぐのをやめる関数。 */
  readonly detach?: () => void;
  refresh(context: Context): Promise<void>;
  /** session を手放すときの既定の後片付け。この Pod が持つ軽い sandbox を消し、重い sandbox は眠らせて手元から外す。 */
  close(context: Context): Promise<void>;
  /** lease を失ったときの後片付け。別の Pod が使っているかもしれない sandbox には触らず、手元から外すだけにする。 */
  forget(): Promise<void>;
}

const CONFIG_POLL_MS = 15_000;
const RULES_POLL_MS = 5 * 60_000;
/**
 * 固定層ごとに、最後に読めた書き込みの決まり。session は開くたびに決まりを読むので、壊れた決まりが置かれたあとに開いた session
 * も、この process が前に読めた決まりで続ける。
 */
const lastReadRules = new WeakMap<object, readonly Rule[]>();

/**
 * 固定層の書き込みの決まりを読む。読めなければ、この process が前に読めた決まりを返す。一度も読めていなければ投げ、決まりの
 * 無いまま session を開かない。止めるはずの書き込みを黙って通すより、仕事を止めて見張りに知らせさせる。
 */
export async function writingRulesOf(deps: Pick<RoleDeps, "fixed" | "log">, role: string): Promise<readonly Rule[]> {
  if (deps.fixed === undefined) return [];
  try {
    const rules = await loadRules(deps.fixed);
    lastReadRules.set(deps.fixed, rules);
    return rules;
  } catch (error) {
    const last = lastReadRules.get(deps.fixed);
    deps.log?.("could not read the fixed layer's rules", { role, error: String(error), keeping: last === undefined ? "none" : "the rules read before" });
    if (last === undefined) throw error;
    return last;
  }
}

/**
 * 有効な設定の版を system prompt の節にする extension。同じ名前で入れ直すと、次の request から新しい版になる。Agent の YAML で
 * 宣言した skill を先に置き、同じ名前の skill を設定の版が持てば、Outer Loop が書き直した設定の版のほうを使う。
 */
export function configExtension(config: RoleConfig, declared: readonly Skill[]): Extension {
  const own = new Set(config.skills.map((skill) => skill.name));
  return defineExtension({
    name: "formica.config",
    sections: [
      section("role", () => config.instructions),
      ...declared.filter((skill) => !own.has(skill.name)).map((skill) => section(`skill-${skill.name}`, () => skill.text)),
      ...config.skills.map((skill) => section(`skill-${skill.name}`, () => skill.text)),
    ],
  });
}

/** Agent の YAML で上書きできる Harness の設定。 */
export interface HarnessOverrides {
  readonly retries?: number;
  readonly compactionReserveTokens?: number;
  readonly cacheRetention?: "none" | "short" | "long";
}

/**
 * 長い context を持つモデルで、会話を畳み始める大きさ。Opus 5.5 は 1,000,000 token の context を持ち、Pi Durable の compaction は
 * context の上限の手前でしか働かないので、見回りの会話は 60 万から 99 万 token まで伸び、一回の呼び出しが重く、古い思い込みが
 * 残った (formica#13)。モデルごとの上書きにして、小さい context のモデルの閾値は変えない。
 */
export const COMPACT_AT_TOKENS = 400_000;
/** 上の大きさに届く前に、背景で畳み始める幅。 */
export const BACKGROUND_COMPACT_TOKENS = 150_000;

/** context が COMPACT_AT_TOKENS より大きいモデルの、compaction の上書き。鍵は Pi Durable の `provider/modelId`。 */
export function compactionOverrides(models: readonly { readonly provider: string; readonly id: string; readonly contextWindow: number }[], reserveTokens: number): Record<string, { reserveTokens: number; backgroundTokens: number }> {
  const out: Record<string, { reserveTokens: number; backgroundTokens: number }> = {};
  for (const model of models) {
    if (!(model.contextWindow > COMPACT_AT_TOKENS)) continue;
    out[`${model.provider}/${model.id}`] = { reserveTokens: model.contextWindow - COMPACT_AT_TOKENS + reserveTokens, backgroundTokens: BACKGROUND_COMPACT_TOKENS };
  }
  return out;
}

/** Agent の YAML の上書きを、役割の既定の Harness の設定に重ねる。書かなかったものは既定のまま。長い context のモデルは早めに畳む。 */
export function harnessSettings(overrides: HarnessOverrides | undefined, models: readonly { readonly provider: string; readonly id: string; readonly contextWindow: number }[] = []): typeof HARNESS_SETTINGS | Record<string, unknown> {
  const reserveTokens = overrides?.compactionReserveTokens ?? HARNESS_SETTINGS.compaction.reserveTokens;
  const modelOverrides = compactionOverrides(models, reserveTokens);
  if (overrides === undefined && Object.keys(modelOverrides).length === 0) return HARNESS_SETTINGS;
  return {
    ...HARNESS_SETTINGS,
    retry: { ...HARNESS_SETTINGS.retry, ...(overrides?.retries === undefined ? {} : { maxRetries: overrides.retries }) },
    compaction: { ...HARNESS_SETTINGS.compaction, reserveTokens, ...(Object.keys(modelOverrides).length === 0 ? {} : { modelOverrides }) },
    stream: { ...HARNESS_SETTINGS.stream, ...(overrides?.cacheRetention === undefined ? {} : { cacheRetention: overrides.cacheRetention }) },
  };
}

/** compaction を切った Harness の設定。 */
function withoutCompaction(settings: typeof HARNESS_SETTINGS | Record<string, unknown>): Record<string, unknown> {
  return { ...settings, compaction: { ...((settings as { compaction?: object }).compaction ?? {}), enabled: false } };
}

/**
 * prompt を固定層から読む役割。judge と QA は評価する側で、PM はどのループからも書き換えない。triage は外からの文章に
 * 最初に触れる役割なので、その prompt は instance の CI が本物のモデルで Promptfoo にかけてから固定層に置く。
 */
export const FIXED_PROMPT_ROLES: readonly Role[] = ["judge", "qa", "pm", "triage"];

/**
 * 固定層の prompts/<role>.md を読む。固定層が無い手元のテストでは undefined を返して既定の prompt を使う。
 * 固定層があるのに prompt が無ければ、ループが書き換えられる既定に落とさず、開くのを拒む。
 */
async function fixedInstructions(deps: RoleDeps, role: Role, colleague = false): Promise<string | undefined> {
  if (!FIXED_PROMPT_ROLES.includes(role) || deps.fixed === undefined) return undefined;
  // judge と QA は、役割の会話の prompt も固定層から読む。いつ採点や回帰の scenario を始めるかを決める prompt を、ループが
  // 書き換えられるコードに置かない。
  const name = colleague ? `prompts/${role}-colleague.md` : `prompts/${role}.md`;
  const text = textOf(await deps.fixed.get(name));
  if (text === undefined || text.trim() === "") throw new Error(`The fixed layer has no ${name}; ${role} does not start without it`);
  return text.trim();
}

/**
 * planner.ts の deskSession が名付けた、一つの Issue の一つの作業の task が持つ session か。planner、QA、builder、judge が
 * Issue ごとに開き、その費用は task の予算に数えられる。
 */
export function isDeskSession(sessionId: string): boolean {
  return /^(planner|qa|builder|judge)-.+-\d+-\d+$/.test(sessionId);
}

/**
 * guard の判定を監査の記録に書く関数。記録に書けなくても判定は変えず、書けなかったことを log に残す。記録の置き場が無ければ
 * undefined。
 */
export function toolDecisionAudit(deps: Pick<RoleDeps, "audit" | "policyVersion" | "log">, sessionId: string, role: Role): GuardOptions["audit"] {
  const audit = deps.audit;
  if (audit === undefined) return undefined;
  return (entry) => {
    const version = deps.policyVersion?.();
    void audit
      .append({ sessionId, role, kind: "tool_decision", subject: entry.tool, detail: { allowed: entry.allowed, reasons: entry.reasons, errors: entry.errors }, ...(version === undefined ? {} : { policyVersion: version }) })
      .catch((error: unknown) => deps.log?.("could not write the audit log", { sessionId, tool: entry.tool, error: String(error) }));
  };
}

/**
 * 役割の Harness を開く。registry はこの session のもので、返事の task、役割の extension、設定の節、最後に guard を入れる。
 * Outer Loop が設定の新しい版を有効にすると、refresh が registry の設定の節を入れ替える。再起動はしない。
 */
export async function openRole(session: SessionContext, deps: RoleDeps, spec: RoleSpec, context: Context): Promise<OpenedRole> {
  const registry = createRegistry();
  registry.install(defineExtension({ name: "formica.remote", tasks: [session.replyTask, ...(spec.tasks ?? [])] }));
  // tenets はどの節よりも先に置く。どの役割にも、選ばなくても入る。
  if (deps.fixed !== undefined) registry.install(createTenetsExtension({ fixed: deps.fixed, rules: deps.rules, ...(deps.formicaRepo === undefined ? {} : { formicaRepo: deps.formicaRepo }) }));
  // 自律して動く決まりは役割の指示より前に置き、予告したまま止まった答えの onYield は、ralph の確かめより先に見る。最初に答えを
  // 決めた hook が勝つので、後ろに置くと ralph がいつも先に決め、steady の戻しが働かない。
  registry.install(createSteadyExtension(deps.extensionSettings?.steady));
  // 読み直したファイルの古い結果と、何も見つからなかった検索の結果を request から外し、context を空ける。モデルは呼ばない。
  // Agent の YAML で extensions を書いたときは、prune を選んだときだけ入れる。
  const chosen = (name: string) => deps.selectedExtensions === undefined || deps.selectedExtensions.includes(name);
  if (chosen("prune")) registry.install(createPruneExtension(deps.extensionSettings?.prune));
  // LLM の呼び出しを、固定層のモデルごとの TPM と同時の数に収める。どの役割のコードが何をしても、この extension は役割の外で入る。
  if (deps.callWindow !== undefined) {
    registry.install(createRateExtension({ window: deps.callWindow, role: spec.role, holder: deps.holder ?? spec.role, limits: () => {
          const scaling = deps.rules().scaling;
          // 評価の記録は評価の schema に残り本番の窓から見えないので、本番と評価で固定層の上限を分けて使う。
          // builder とほかの役割でも上限を分ける。builder の利用者は builder の名の行を自由に書けるので、分けずに数えると、偽の
          // 呼び出しの行でほかの役割の呼び出しを止められる。
          return scaling === undefined ? undefined : modelLimitsFor(scaling, deps.budget ?? "production", spec.role);
        }, ...(deps.log === undefined ? {} : { log: deps.log }) }));
  }
  // Issue の作業の session は、一つで固定層の task の予算を越えたら、次のモデルの呼び出しを送る前に断る。task の予算はその
  // session を含む作業すべての合計なので、一つの session が越えていれば task も必ず越えている。役割の常駐の session は何日も
  // 続いて task の予算と比べられないので絞らない。
  if (isDeskSession(session.sessionId) && session.services.sessionCost !== undefined) {
    const cost = session.services.sessionCost;
    registry.install(createBudgetExtension({ name: `the session ${session.sessionId}`, limit: () => deps.rules().budgets.task.maxCostUsd, spent: () => cost(session.sessionId), ...(deps.log === undefined ? {} : { log: deps.log }) }));
  }
  const web = deps.web !== undefined && WEB_ROLES.includes(spec.role) ? [createWebExtension({ ...deps.web, rules: deps.rules })] : [];
  const added = addedExtensions(deps, spec.role);
  const refused = policyRefusedExtensions(added, deps.policy(), spec.role, spec.loop);
  if (refused.length > 0) throw new Error(`the trust policy lets the ${spec.role} role call none of the tools of ${refused.join(", ")}; remove them from the Agent or change the fixed layer`);
  for (const extension of selectExtensions([...spec.extensions, ...web, ...added, ...(deps.extraExtensions ?? [])], deps.selectedExtensions)) registry.install(extension);
  const fixedPrompt = spec.instructions === undefined ? await fixedInstructions(deps, spec.role) : ((await fixedInstructions(deps, spec.role, true)) ?? spec.instructions);
  let current = fixedPrompt === undefined ? ((await deps.configs.active(spec.role)) ?? undefined) : undefined;
  let config = fixedPrompt === undefined ? (current?.data ?? DEFAULT_CONFIGS[spec.role]) : { ...DEFAULT_CONFIGS[spec.role], instructions: fixedPrompt, skills: [] };
  const declared = deps.skills ?? loadSkills(spec.role, undefined, undefined, deps.rules());
  registry.install(configExtension(config, declared));
  // guard の判定は、通したものも断ったものも監査の記録に残す。
  const audit = toolDecisionAudit(deps, session.sessionId, spec.role);
  registry.install(createGuardExtension({ role: spec.role, loop: spec.loop, policy: deps.policy, rules: deps.rules, ...(audit === undefined ? {} : { audit }) }));
  // 書き込みの決まりは guard のあとに置く。信頼ポリシーが通した書き込みだけを、決まりで確かめる。
  let writingRules = chosen("rules") ? await writingRulesOf(deps, spec.role) : [];
  let rulesReadAt = (deps.now ?? Date.now)();
  if (chosen("rules")) registry.install(createRulesExtension(() => writingRules));
  const rootRef: { id?: Conversation["id"] } = {};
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
        root: () => rootRef.id as never,
        ...(deps.log === undefined ? {} : { log: (m: string) => deps.log?.(m, { sessionId: session.sessionId }) }),
      }),
      settings: spec.compaction === false ? withoutCompaction(harnessSettings(deps.harness, deps.models.getModels())) : harnessSettings(deps.harness, deps.models.getModels()),
      ...(deps.now === undefined ? {} : { now: deps.now }),
      ...(deps.setTimer === undefined ? {} : { setTimer: deps.setTimer }),
    },
    context,
  );
  const model = spec.model ?? deps.model;
  const thinkingLevel = deps.thinkingLevel ?? DEFAULT_THINKING[spec.role];
  const maxTurns = deps.maxTurns ?? spec.maxTurns;
  const root = await harness.root(context, {
    agent: { model, thinkingLevel, ...(maxTurns === undefined ? {} : { maxTurns }) },
  });
  // root は会話を作るときにだけ agent を書く。常駐の会話は何か月も続くので、Agent の YAML でモデルや考える深さや turn の上限を変えたら、
  // 開き直したときに今の会話にも書き直す。
  const stored = await root.agent(context);
  if (stored.model?.provider !== model.provider || stored.model.modelId !== model.modelId || stored.thinkingLevel !== thinkingLevel || stored.maxTurns !== maxTurns) {
    await root.configure({ model, thinkingLevel, maxTurns: maxTurns ?? null }, context);
  }
  rootRef.id = root.id;
  const detach = spec.attach?.(harness, context);
  let checkedAt = 0;
  return {
    harness,
    root,
    registry,
    ...(detach === undefined ? {} : { detach }),
    config: () => config,
    close: () => deps.router.detach(session.sessionId, true),
    forget: () => deps.router.detach(session.sessionId, false),
    async refresh() {
      // 固定層の決まりは五分ごとに読み直す。壊れた決まりが置かれても、前に読めた決まりで続ける。
      const at = (deps.now ?? Date.now)();
      if (chosen("rules") && at - rulesReadAt >= RULES_POLL_MS) {
        rulesReadAt = at;
        writingRules = await writingRulesOf(deps, spec.role).catch(() => writingRules);
      }
      // 固定層の prompt で動く役割は、Outer Loop の設定の版を読まない。
      if (fixedPrompt !== undefined) return;
      const now = (deps.now ?? Date.now)();
      if (now - checkedAt < CONFIG_POLL_MS) return;
      checkedAt = now;
      const active = await deps.configs.active(spec.role);
      if (active === undefined || active.version === current?.version) return;
      current = active;
      config = active.data;
      registry.install(configExtension(config, declared));
      deps.log?.("installed a new configuration", { role: spec.role, version: active.version });
    },
  };
}

/** OpenedRole を worker が扱う OpenedSession にする。 */
/**
 * 止めた run の sandbox を、作業領域を包んで置き場に残してから消す。包めなくても消す。消さずに残すと、止めた task の sandbox が
 * 動き続けるか、次の task が前の作業領域を受け取る。この Pod がつないでいない sandbox は起こさずに消す。
 */
export async function releaseStopped(
  deps: Pick<RoleDeps, "router" | "log">,
  sessionId: string,
  archive: { readonly prefix: string; readonly put: (key: string, body: Uint8Array | string) => Promise<unknown> },
  context: Context,
): Promise<void> {
  try {
    const key = await deps.router.ifLive(sessionId, (env) => archiveStoppedWorkspace(env, archive.put, archive.prefix, context));
    deps.log?.(key === undefined ? "stopped sandbox was not connected; released without an archive" : "archived the stopped sandbox", { sessionId, ...(key === undefined ? {} : { key }) });
  } catch (error) {
    deps.log?.("could not archive the stopped sandbox", { sessionId, error: String(error).slice(0, 800) });
  }
  await deps.router.release(sessionId);
}

export function asSession(opened: OpenedRole, extra: Partial<OpenedSession> = {}): OpenedSession {
  return {
    harness: opened.harness,
    conversationFor: () => Promise.resolve(opened.root.id),
    abort: (_reason, context) => opened.root.abort(context, { background: true }),
    refresh: (context) => opened.refresh(context),
    close: (context) => opened.close(context),
    forget: () => opened.forget(),
    ...extra,
  };
}

export { BACKGROUND_CONTEXT };

/** 役割の GitHub の extension。自分の App の名で読み書きし、同僚の役割の文章は引用として渡す。 */
export function githubExtension(deps: RoleDeps, role: Role, writes: GitHubExtensionOptions["writes"] = []) {
  if (deps.identity === undefined) throw new Error(`${role} needs its GitHub App`);
  const formicaLogins = Object.values(deps.colleagues ?? {}).filter((login): login is string => typeof login === "string");
  const colleagues = Object.fromEntries(Object.entries(deps.colleagues ?? {}).filter(([, login]) => typeof login === "string")) as Partial<Record<Role, string>>;
  return createGitHubExtension({ role, github: deps.identity.github, policy: deps.policy, formicaLogins, colleagues, self: deps.identity.login, writes });
}

/**
 * 固定層にあるリポジトリの rig。rig の無いリポジトリでは、役割は作業を始めない。製品の tenets が無いリポジトリでも始めない。
 * どの役割も tenets を最優先に守るので、守るものが書かれていない製品で仕事を進めない。
 */
export async function rigFor(deps: Pick<RoleDeps, "fixed">, repo: string): Promise<RigManifest> {
  const tenets = textOf(await deps.fixed?.get(productTenetsKey(repo)));
  if (tenets === undefined || tenets.trim() === "") throw new Error(`No tenets for ${repo} in the fixed layer; a human writes ${productTenetsKey(repo)} first`);
  return loadRig(deps.fixed, repo);
}

/**
 * 固定層から製品の rig を読み、playbook の file も読んで、sandbox に置けるよう rig に持たせる。builder も judge もこれで読むので、
 * judge は自分の新しい sandbox に、固定層の中身をそのまま置き直す。無い file は、書き手の誤りとして止める。
 */
export async function loadRig(fixed: ObjectStore | undefined, repo: string, key = `rigs/${repo.replace("/", "__")}.json`): Promise<RigManifest> {
  const raw = textOf(await fixed?.get(key));
  if (raw === undefined) throw new Error(`No rig for ${repo} in the fixed layer`);
  const rig = parseRigManifest(JSON.parse(raw));
  const assets: Record<string, string> = {};
  for (const file of rig.files ?? []) {
    const text = textOf(await fixed?.get(playbookKey(repo, file)));
    if (text === undefined) throw new Error(`The rig for ${repo} names ${file}, but the fixed layer has no ${playbookKey(repo, file)}`);
    assets[file] = text;
  }
  return Object.keys(assets).length === 0 ? rig : { ...rig, assets };
}

/** 製品の playbook の file を固定層に置く場所。rig や tenets と同じく owner__repo の名前にする。 */
export const playbookKey = (repo: string, file: string): string => `playbooks/${repo.replace("/", "__")}/${file}`;

/** Issue の鍵。holdout の置き場と、作業の重なりを見分けるのに使う。 */
export const issueKey = (repo: string, number: number): string => `${repo}#${number}`;

export type GitHubOutput = "github_push" | "github_create_pr" | "github_merge_pr" | "github_create_issue" | "github_label" | "github_assign" | "github_review" | "github_comment" | "github_reopen_issue";

/**
 * GitHub の client の書き込みと、それに当たる信頼ポリシーの出力の決まり。どの書き込みも一つ目の引数がリポジトリになる。
 * enableAutoMerge は PR の node ID しか取らないので、ここでは確かめず、呼ぶ側が直前に作った PR に限る。
 */
export const GITHUB_WRITES: Readonly<Record<string, GitHubOutput>> = {
  createPullRequest: "github_create_pr",
  updatePullRequest: "github_create_pr",
  requestReviewers: "github_create_pr",
  mergePullRequest: "github_merge_pr",
  createIssue: "github_create_issue",
  reopenIssue: "github_reopen_issue",
  createIssueComment: "github_comment",
  updateIssueComment: "github_comment",
  addLabels: "github_label",
  removeLabel: "github_label",
  addAssignees: "github_assign",
  removeAssignees: "github_assign",
  holdIssue: "github_assign",
  releaseIssue: "github_assign",
  createReview: "github_review",
  createStatus: "github_review",
};

/** 書き込みでも、リポジトリを引数に取らないので GITHUB_WRITES で確かめられないもの。 */
export const UNGUARDED_GITHUB_WRITES: ReadonlySet<string> = new Set(["enableAutoMerge"]);

/**
 * 役割の GitHub の client を包み、どの書き込みも、送る前に信頼ポリシーの出力の決まりで確かめる。呼ぶ側が outputRefusal を
 * 書き忘れても、決まりの外の書き込みは GitHub に届かない。
 */
export function guardGitHub<T extends object>(github: T, role: Role, policy: RoleDeps["policy"]): T {
  return new Proxy(github, {
    get(target, property) {
      const value = Reflect.get(target, property, target) as unknown;
      if (typeof value !== "function") return value;
      const action = typeof property === "string" ? GITHUB_WRITES[property] : undefined;
      if (action === undefined) return (value as (...args: unknown[]) => unknown).bind(target);
      return (...args: unknown[]) => {
        const repo = args[0];
        if (typeof repo !== "string") return Promise.reject(new Error(`${String(property)} needs a repository`));
        const refusal = outputRefusal({ policy }, role, action, repo);
        if (refusal !== undefined) return Promise.reject(new Error(refusal));
        return (value as (...a: unknown[]) => unknown).apply(target, args);
      };
    },
  });
}

/**
 * 役割が GitHub に書く前に、信頼ポリシーの出力の決まりで確かめる。GitHub App の権限でも絞るが、App の権限は粗いので、役割ごとに
 * 書けることと allowlist のリポジトリかどうかを、ここでも確かめる。許されなければ理由を返す。
 */
export function outputRefusal(deps: Pick<RoleDeps, "policy">, role: Role, action: GitHubOutput, repo: string): string | undefined {
  const decision = deps.policy().authorizeOutput({ role, action, repo });
  return decision.allowed ? undefined : `The trust policy does not let ${role} use ${action} in ${repo}.`;
}

/** outputRefusal と同じく確かめ、許されなければ投げる。task の中で GitHub に書く前に使う。 */
export function assertOutput(deps: Pick<RoleDeps, "policy">, role: Role, action: GitHubOutput, repo: string): void {
  const refusal = outputRefusal(deps, role, action, repo);
  if (refusal !== undefined) throw new Error(refusal);
}
