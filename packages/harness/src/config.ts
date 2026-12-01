import { readFileSync } from "node:fs";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import { deniedImage, deniedMcpServer, ROLES, type FixedLayerRules, type Role } from "@formica/core";
import type { LspServerConfig } from "./extensions/lsp.ts";
import type { McpServerConfig } from "./extensions/mcp.ts";
import type { HarnessOverrides } from "./roles/common.ts";
import type { SkillRef } from "./skills.ts";

/**
 * Agent の CRD から operator が作る設定。operator はこれを ConfigMap にし、harness の Pod に /etc/formica/agent.json として渡す。
 * 認証情報はここに入らない。Secret は別の volume でつなぐ。
 */
export interface AgentConfig {
  readonly role: Role;
  readonly model: { readonly provider: string; readonly modelId: string };
  readonly smallModel?: { readonly provider: string; readonly modelId: string };
  readonly contextWindow?: number;
  /** 考える深さ。省けば役割の既定。 */
  readonly thinkingLevel?: ModelThinkingLevel;
  readonly extensions?: readonly string[];
  readonly lsp?: readonly LspServerConfig[];
  readonly mcp?: readonly McpServerConfig[];
  readonly sandbox?: { readonly pool: string; readonly idleSeconds?: number };
  /** 宣言した skill。省けば役割の既定、空の list なら skill を入れない。 */
  readonly skills?: readonly SkillRef[];
  /** 会話ごとの turn の上限。省けば会話ごとの既定。 */
  readonly maxTurns?: number;
  /** Pi Durable の Harness の設定の上書き。 */
  readonly harness?: HarnessOverrides;
  /** extension の中の設定。省いたものは extension の既定を使う。 */
  readonly extensionSettings?: ExtensionSettings;
}

/** Agent の YAML で替えられる extension の中の設定。どれも正の整数で、省けば extension の既定。 */
export interface ExtensionSettings {
  readonly prune?: { readonly protectedChars?: number; readonly batchChars?: number };
  readonly steady?: { readonly maxResultChars?: number; readonly repeatLimit?: number; readonly errorStreakLimit?: number };
  readonly todo?: { readonly nudgeLimit?: number };
  readonly ralph?: { readonly maxContinues?: number };
}

function checkExtensionSettings(settings: unknown): void {
  if (settings === undefined) return;
  const known: Record<string, readonly string[]> = { prune: ["protectedChars", "batchChars"], steady: ["maxResultChars", "repeatLimit", "errorStreakLimit"], todo: ["nudgeLimit"], ralph: ["maxContinues"] };
  if (settings === null || typeof settings !== "object") throw new Error("agent config extensionSettings must be an object");
  for (const [name, fields] of Object.entries(settings)) {
    if (!(name in known)) throw new Error(`agent config extensionSettings has an unknown extension: ${name}`);
    for (const [field, value] of Object.entries(fields as object)) {
      if (!known[name]!.includes(field)) throw new Error(`agent config extensionSettings.${name} has an unknown field: ${field}`);
      if (!(Number.isInteger(value) && (value as number) >= 1)) throw new Error(`agent config extensionSettings.${name}.${field} must be a positive integer`);
    }
  }
}

/** Pi の考える深さ。Agent の CRD の enum と同じ。 */
export const THINKING_LEVELS: readonly ModelThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

export function parseAgentConfig(text: string): AgentConfig {
  const value = JSON.parse(text) as Partial<AgentConfig>;
  if (value.role === undefined || !(ROLES as readonly string[]).includes(value.role)) throw new Error(`agent config has an unknown role: ${String(value.role)}`);
  if (value.model?.provider === undefined || value.model.modelId === undefined) throw new Error("agent config needs a model");
  if (value.thinkingLevel !== undefined && !THINKING_LEVELS.includes(value.thinkingLevel)) throw new Error(`agent config has an unknown thinkingLevel: ${String(value.thinkingLevel)}`);
  if (value.skills !== undefined && !Array.isArray(value.skills)) throw new Error("agent config skills must be a list");
  if (value.maxTurns !== undefined && !(Number.isInteger(value.maxTurns) && value.maxTurns >= 1)) throw new Error("agent config maxTurns must be a positive integer");
  checkExtensionSettings(value.extensionSettings);
  const h = value.harness;
  if (h?.cacheRetention !== undefined && !["none", "short", "long"].includes(h.cacheRetention)) throw new Error(`agent config has an unknown cacheRetention: ${String(h.cacheRetention)}`);
  if (h?.retries !== undefined && !(Number.isInteger(h.retries) && h.retries >= 0)) throw new Error("agent config harness.retries must be zero or more");
  if (h?.compactionReserveTokens !== undefined && !(Number.isInteger(h.compactionReserveTokens) && h.compactionReserveTokens >= 1024)) throw new Error("agent config harness.compactionReserveTokens must be 1024 or more");
  return value as AgentConfig;
}

/** オブジェクトストアの場所。s3://bucket/prefix か file:///dir。 */
export type StoreLocation = { readonly kind: "s3"; readonly bucket: string; readonly prefix: string } | { readonly kind: "file"; readonly dir: string };

export function parseStoreLocation(url: string): StoreLocation {
  // host を書かない URL は libpq と同じく同じ機械の socket につなぐ。WHATWG の URL は空の host を読めないので localhost と読む。
  const parsed = new URL(url.replace(/^(\w+:\/\/(?:[^/?#@]*@)?)(?=[/?#]|$)/, "$1localhost"));
  if (parsed.protocol === "s3:") return { kind: "s3", bucket: parsed.host, prefix: parsed.pathname.replace(/^\//, "") };
  if (parsed.protocol === "file:") return { kind: "file", dir: decodeURIComponent(parsed.pathname) };
  throw new Error(`Unsupported object store ${url}; use s3:// or file://`);
}

export type BusLocation =
  | { readonly kind: "eventbridge"; readonly eventBusName: string; readonly queueUrl: string; readonly replay?: { archiveArn: string; busArn: string; ruleArn: string; queueUrl: string } }
  | { readonly kind: "nats"; readonly servers: string; readonly stream: string }
  | { readonly kind: "none" };

export interface ProcessConfig {
  readonly command: "worker" | "connector" | "benchmark" | "replay" | "score" | "watch" | "mcp-proxy" | "mock" | "dispatch";
  /** session を Temporal で配るときの接続。渡さなければ、worker が Aurora の lease を見て自分で拾う。 */
  readonly temporal?: { readonly address: string; readonly namespacePrefix?: string; readonly tokenFile?: string; readonly capacity?: number; readonly shutdownGraceMs?: number };
  /** 一つの Pod が同時に動かす session の数。operator が Agent の capacity から渡す。Temporal を使わない lease の動き方でも効かせる。 */
  readonly capacity?: number;
  readonly databaseUrl: string;
  readonly schema: string;
  readonly holder: string;
  readonly objects: StoreLocation;
  readonly fixed: StoreLocation;
  readonly holdout?: StoreLocation;
  readonly secretsDir: string;
  /**
   * 重い sandbox の取り方。local は harness の process の中で daemon を動かし、隔離しないので、明示したときだけ使う。
   * 何も書かなければ none で、重い sandbox を取ろうとすると拒む。設定を書き忘れた役割が、harness の Pod の中でモデルの
   * コマンドを動かさないようにする。
   */
  readonly sandbox: { readonly kind: "agent-sandbox"; readonly namespace: string } | { readonly kind: "local" } | { readonly kind: "none" };
  readonly github?: { readonly apiUrl: string; readonly gitUrl: string };
  readonly slackUrl?: string;
  readonly outlookUrl?: string;
  readonly bus: BusLocation;
  readonly bindHost: string;
  readonly port: number;
  readonly formicaRepo?: string;
  /** この process の役割の GitHub App の login。役割はこの名で GitHub に書き、自分が書いたものを見分ける。 */
  readonly githubLogin?: string;
  /** 役割ごとの GitHub App の login。知らせる先を決め、同僚の文章を引用として渡す。 */
  readonly githubLogins: Readonly<Partial<Record<Role, string>>>;
  /** 評価の Job。流す側は今のイメージで、採点する側は固定層のイメージで、別々の ServiceAccount で動く。 */
  readonly jobs?: { readonly namespace: string; readonly serviceAccount: string; readonly image: string; readonly scorerServiceAccount: string; readonly scorerImage: string };
}

type Env = Readonly<Record<string, string | undefined>>;

const required = (env: Env, name: string): string => {
  const value = env[name];
  if (value === undefined || value === "") throw new Error(`${name} is required`);
  return value;
};

/** 秘密は _FILE の変数でファイルから読む。値そのものを環境変数に置かない。 */
const secretOrFile = (env: Env, name: string): string => {
  const file = env[`${name}_FILE`];
  if (file !== undefined && file !== "") return readFileSync(file, "utf8").trim();
  return required(env, name);
};

/**
 * データベースの接続は、同じ機械の中のほかは証明書と名前を確かめて結ぶ。sslmode=require は暗号にするだけで相手を確かめず、
 * VPC の中で Aurora を名乗る相手に、利用者のパスワードと session の記録を渡してしまう。
 */
export function verifiedDatabaseUrl(url: string): string {
  // host を書かない URL は libpq と同じく同じ機械の socket につなぐ。WHATWG の URL は空の host を読めないので localhost と読む。
  const parsed = new URL(url.replace(/^(\w+:\/\/(?:[^/?#@]*@)?)(?=[/?#]|$)/, "$1localhost"));
  const host = parsed.searchParams.get("host") ?? decodeURIComponent(parsed.hostname);
  const local = host === "" || host.startsWith("/") || ["localhost", "127.0.0.1", "[::1]", "::1"].includes(host);
  if (!local && parsed.searchParams.get("sslmode") !== "verify-full") throw new Error(`DATABASE_URL must use sslmode=verify-full for ${host}`);
  return url;
}

/**
 * process の設定を環境変数から読む。待ち受けの既定は loopback で、Pod の中では FORMICA_BIND_HOST で広げる。
 * どの口も ClusterIP の Service の外には出さない。
 */
function sandboxFrom(env: Readonly<Record<string, string | undefined>>): ProcessConfig["sandbox"] {
  const kind = env.FORMICA_SANDBOX;
  if (kind === "agent-sandbox") return { kind: "agent-sandbox", namespace: required(env, "FORMICA_SANDBOX_NAMESPACE") };
  if (kind === "local") return { kind: "local" };
  if (kind === undefined || kind === "" || kind === "none") return { kind: "none" };
  throw new Error(`Unknown FORMICA_SANDBOX ${kind}; use agent-sandbox, local or none`);
}

export function parseProcessConfig(argv: readonly string[], env: Env): ProcessConfig {
  const command = (argv[0] ?? "worker") as ProcessConfig["command"];
  if (!["worker", "connector", "benchmark", "replay", "score", "watch", "mcp-proxy", "mock", "dispatch"].includes(command)) throw new Error(`Unknown command ${command}`);
  const busKind = env.FORMICA_BUS ?? "none";
  const bus: BusLocation =
    busKind === "eventbridge"
      ? {
          kind: "eventbridge",
          eventBusName: required(env, "FORMICA_EVENT_BUS"),
          queueUrl: required(env, "FORMICA_INBOX_QUEUE_URL"),
          ...(env.FORMICA_REPLAY_ARCHIVE_ARN === undefined
            ? {}
            : {
                replay: {
                  archiveArn: env.FORMICA_REPLAY_ARCHIVE_ARN,
                  busArn: required(env, "FORMICA_REPLAY_BUS_ARN"),
                  ruleArn: required(env, "FORMICA_REPLAY_RULE_ARN"),
                  queueUrl: required(env, "FORMICA_REPLAY_QUEUE_URL"),
                },
              }),
        }
      : busKind === "nats"
        ? { kind: "nats", servers: required(env, "FORMICA_NATS_URL"), stream: env.FORMICA_NATS_STREAM ?? "formica" }
        : { kind: "none" };
  const temporalAddress = env.FORMICA_TEMPORAL_ADDRESS;
  return {
    command,
    ...(temporalAddress === undefined || temporalAddress === ""
      ? {}
      : {
          temporal: {
            address: temporalAddress,
            ...(env.FORMICA_TEMPORAL_NAMESPACE_PREFIX === undefined ? {} : { namespacePrefix: env.FORMICA_TEMPORAL_NAMESPACE_PREFIX }),
            ...(env.FORMICA_TEMPORAL_TOKEN_FILE === undefined ? {} : { tokenFile: env.FORMICA_TEMPORAL_TOKEN_FILE }),
            ...(env.FORMICA_CAPACITY === undefined ? {} : { capacity: Number(env.FORMICA_CAPACITY) }),
            ...(env.FORMICA_SHUTDOWN_GRACE_MS === undefined ? {} : { shutdownGraceMs: Number(env.FORMICA_SHUTDOWN_GRACE_MS) }),
          },
        }),
    ...(env.FORMICA_CAPACITY === undefined ? {} : { capacity: Number(env.FORMICA_CAPACITY) }),
    databaseUrl: verifiedDatabaseUrl(secretOrFile(env, "DATABASE_URL")),
    schema: env.FORMICA_SCHEMA ?? "formica",
    holder: env.POD_NAME ?? `local-${process.pid}`,
    objects: parseStoreLocation(required(env, "FORMICA_OBJECTS")),
    fixed: parseStoreLocation(required(env, "FORMICA_FIXED")),
    ...(env.FORMICA_HOLDOUT === undefined ? {} : { holdout: parseStoreLocation(env.FORMICA_HOLDOUT) }),
    secretsDir: env.FORMICA_SECRETS_DIR ?? "/var/run/formica/secrets",
    sandbox: sandboxFrom(env),
    ...(env.FORMICA_GITHUB_URL === undefined ? {} : { github: { apiUrl: env.FORMICA_GITHUB_URL, gitUrl: env.FORMICA_GIT_URL ?? env.FORMICA_GITHUB_URL } }),
    ...(env.FORMICA_SLACK_URL === undefined ? {} : { slackUrl: env.FORMICA_SLACK_URL }),
    ...(env.FORMICA_OUTLOOK_URL === undefined ? {} : { outlookUrl: env.FORMICA_OUTLOOK_URL }),
    bus,
    bindHost: env.FORMICA_BIND_HOST ?? "127.0.0.1",
    port: Number(env.FORMICA_PORT ?? "8080"),
    ...(env.FORMICA_REPO === undefined ? {} : { formicaRepo: env.FORMICA_REPO }),
    ...(env.FORMICA_GITHUB_LOGIN === undefined || env.FORMICA_GITHUB_LOGIN === "" ? {} : { githubLogin: env.FORMICA_GITHUB_LOGIN }),
    githubLogins: parseLogins(env.FORMICA_GITHUB_LOGINS ?? ""),
    ...(env.FORMICA_JOB_IMAGE === undefined
      ? {}
      : {
          jobs: {
            namespace: required(env, "FORMICA_JOB_NAMESPACE"),
            serviceAccount: required(env, "FORMICA_JOB_SERVICE_ACCOUNT"),
            image: env.FORMICA_JOB_IMAGE,
            scorerServiceAccount: required(env, "FORMICA_SCORER_SERVICE_ACCOUNT"),
            scorerImage: required(env, "FORMICA_SCORER_IMAGE"),
          },
        }),
  };
}

/**
 * mock と MCP の proxy の設定。どちらも session も store も使わないので、データベースとオブジェクトストアの設定は読まない。
 * 待ち受けの既定は loopback で、Pod の中では FORMICA_BIND_HOST で広げる。
 */
export function parseServeConfig(env: Env): { readonly secretsDir: string; readonly bindHost: string; readonly port: number } {
  return {
    secretsDir: env.FORMICA_SECRETS_DIR ?? "/var/run/formica/secrets",
    bindHost: env.FORMICA_BIND_HOST ?? "127.0.0.1",
    port: Number(env.FORMICA_PORT ?? "8080"),
  };
}

/** role=login をカンマで並べた、役割ごとの GitHub App の login を読む。知らない役割の名は受けない。 */
export function parseLogins(text: string): Readonly<Partial<Record<Role, string>>> {
  const out: Partial<Record<Role, string>> = {};
  for (const pair of text.split(",").map((p) => p.trim()).filter((p) => p !== "")) {
    const [role, login] = pair.split("=");
    if (role === undefined || login === undefined || login === "" || !(ROLES as readonly string[]).includes(role)) throw new Error(`FORMICA_GITHUB_LOGINS has an unknown entry: ${pair}`);
    out[role as Role] = login;
  }
  return out;
}

/** repo=context をカンマで並べた、mock の ruleset が merge の条件にする commit status を読む。 */
export function parseRequiredStatuses(text: string, allowEmpty = false): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  for (const pair of text.split(",").map((p) => p.trim()).filter((p) => p !== "")) {
    const [key, value] = pair.split("=");
    if (key === undefined || value === undefined || key === "" || (value === "" && !allowEmpty)) throw new Error(`a mock ruleset setting has a bad entry: ${pair}`);
    out[key] = [...(out[key] ?? []), ...(value === "" ? [] : [value])];
  }
  return out;
}

/**
 * FORMICA_SANDBOX_IMAGES の pool ごとの sandbox のイメージ。render.mjs が instance の tags と pools から書く JSON。書かなければ空。
 * builder は commit の trailer と証拠に確かめた sandbox のイメージを残し、固定層が断るイメージの pool では起動しない。
 */
export function parseSandboxImages(text: string | undefined): Readonly<Record<string, string>> {
  if (text === undefined || text.trim() === "") return {};
  const value = JSON.parse(text) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.values(value).some((v) => typeof v !== "string" || !/^[\w./:@-]+$/.test(v))) {
    throw new Error("FORMICA_SANDBOX_IMAGES must be a JSON object of pool names to image references");
  }
  return value as Record<string, string>;
}

/**
 * 固定層の denylist が、この Agent の起動を断るわけ。MCP のサーバーは名前で、sandbox の pool と評価の Job のイメージは digest で
 * 比べる。rig はどの pool も選べるので、sandbox は Agent の pool だけでなく、渡されたすべての pool のイメージを確かめる。
 */
export function denylistRefusals(rules: Pick<FixedLayerRules, "denylist">, agent: Pick<AgentConfig, "mcp">, sandboxImages: Readonly<Record<string, string>>, jobImages: readonly (string | undefined)[]): string[] {
  return [
    ...(agent.mcp ?? []).filter((server) => deniedMcpServer(rules, server.name)).map((server) => `the MCP server ${server.name} is on the denylist`),
    ...Object.entries(sandboxImages).flatMap(([pool, image]) => {
      const denied = deniedImage(rules, image);
      return denied === undefined ? [] : [`the sandbox pool ${pool}: ${denied}`];
    }),
    ...jobImages.flatMap((image) => {
      const denied = image === undefined ? undefined : deniedImage(rules, image);
      return denied === undefined ? [] : [`the evaluation job image: ${denied}`];
    }),
  ];
}

/** argv の --name value を読む。 */
export function flag(argv: readonly string[], name: string): string | undefined {
  const index = argv.indexOf(`--${name}`);
  return index < 0 ? undefined : argv[index + 1];
}
