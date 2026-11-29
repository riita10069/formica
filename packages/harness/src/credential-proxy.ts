import { createServer, type Server } from "node:http";
import { gunzipSync } from "node:zlib";
import { gitHubAppToken } from "@formica/connectors";
import type { Role, SecretSource } from "@formica/core";
import { githubWriteRefusal, pushRefusal } from "./github-policy.ts";
import type { CallerVerifier } from "./mcp-proxy.ts";

/** git は大きな要求の本文を gzip で送る。確かめるときは解いて読む。upstream へは受けたままを送る。 */
function gitBody(body: Buffer, encoding: string | string[] | undefined): Buffer {
  if (String(encoding ?? "").toLowerCase() !== "gzip") return body;
  try {
    return gunzipSync(body);
  } catch {
    return Buffer.alloc(0);
  }
}

async function readBody(request: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/** 役割の harness が認証の proxy に名乗る projected ServiceAccount token の audience。ほかの用途の token を使い回させない。 */
export const CREDENTIAL_PROXY_AUDIENCE = "formica-credentials";

/**
 * 認証の proxy が代わりに名乗る upstream。github は GitHub の REST の API、git は git の smart HTTP、slack は Slack の Web API。
 * mock でも本物でも、URL だけが違う。
 */
export interface CredentialUpstreams {
  readonly github?: string;
  readonly git?: string;
  readonly slack?: string;
}

/** 役割ごとの秘密。github-token か、github-app-id と github-app-private-key と github-installation-id、slack-bot-token を持つ。 */
export type RoleSecrets = (role: string) => SecretSource;

const ROLE_ACCOUNT = /^system:serviceaccount:([a-z0-9-]+):formica-([a-z]+)$/;

// 呼び手の名乗りと、upstream に渡すと困るものは写さない。content-encoding も落とす。fetch は圧縮された応答を展開して渡すので、
// そのまま写すと受け手が平文を解こうとして壊れる。
const DROPPED = new Set(["authorization", "host", "cookie", "connection", "content-length", "content-encoding", "transfer-encoding", "keep-alive", "upgrade", "proxy-authorization", "set-cookie"]);
// 要求の本文は受けたままを送るので、要求の content-encoding は写す。落とすと、gzip の本文を upstream が平文として読む。
const DROPPED_REQUEST = new Set([...DROPPED].filter((h) => h !== "content-encoding"));

/** Bearer か、git が送る Basic の password から、呼び手の token を取り出す。 */
export function callerToken(header: string | undefined): string | undefined {
  if (header === undefined) return undefined;
  if (header.startsWith("Bearer ")) return header.slice(7).trim() || undefined;
  if (header.startsWith("Basic ")) {
    const decoded = Buffer.from(header.slice(6), "base64").toString("utf8");
    const at = decoded.indexOf(":");
    return at < 0 ? undefined : decoded.slice(at + 1) || undefined;
  }
  return undefined;
}

/**
 * 役割の GitHub App と Slack の bot の認証情報を持ち、役割の代わりに名乗る proxy。Managed Agents の、harness に認証情報を
 * 一切知らせず vault と proxy が名乗る形に合わせた。harness は自分の ServiceAccount の token で proxy に名乗るだけで、App の
 * 秘密鍵も installation の token も Slack の token も、harness の process に入らない。
 *
 * 呼び手は TokenReview で確かめ、formica の namespace の formica-<役割> の ServiceAccount だけを通す。名乗った役割の秘密だけを
 * 使うので、builder の process は builder の App としてしか GitHub に書けない。どの道を呼べるかは App の権限が決め、Cedar の
 * 信頼ポリシーの確かめは今までどおり harness が書き込みの前に行う。既定では loopback にだけ bind し、Pod では ClusterIP の Service
 * の外には出さない。
 */
export function startCredentialProxy(options: {
  readonly upstreams: CredentialUpstreams;
  readonly secrets: RoleSecrets;
  readonly verifier: CallerVerifier;
  readonly port: number;
  readonly host?: string;
  /** 役割の ServiceAccount のある namespace。 */
  readonly namespace?: string;
  /** GitHub App の installation の token が届くリポジトリの名前。App が owner のすべてのリポジトリに入っていても、ここに絞る。 */
  readonly repositories?: readonly string[];
  readonly fetch?: typeof fetch;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<Server> {
  const call = options.fetch ?? fetch;
  const namespace = options.namespace ?? "formica";
  const githubTokens = new Map<string, () => Promise<string>>();
  const tokenSource = async (role: string): Promise<() => Promise<string>> => {
    const secrets = options.secrets(role);
    const key = await secrets.get("github-app-private-key").catch(() => "");
    if (key === "") return () => secrets.get("github-token");
    const installation = (await secrets.get("github-installation-id").catch(() => "")).trim();
    return gitHubAppToken({ apiUrl: options.upstreams.github ?? "https://api.github.com", appId: (await secrets.get("github-app-id")).trim(), privateKey: key, ...(installation === "" ? {} : { installationId: installation }), ...(options.repositories === undefined ? {} : { repositories: options.repositories }) });
  };
  // installation の token は役割ごとに一つの出し手で持ち、切れる前に取り直す。
  const githubToken = async (role: string): Promise<string> => {
    const known = githubTokens.get(role);
    if (known !== undefined) return known();
    const created = await tokenSource(role);
    githubTokens.set(role, created);
    return created();
  };

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://proxy");
      if (url.pathname === "/healthz") return void response.writeHead(200).end("ok");
      const match = /^\/(github|git|slack)(\/.*)?$/.exec(url.pathname);
      const kind = match?.[1] as keyof CredentialUpstreams | undefined;
      const upstream = kind === undefined ? undefined : options.upstreams[kind];
      if (match === null || kind === undefined || upstream === undefined) return void response.writeHead(404).end();
      const token = callerToken(request.headers.authorization);
      const caller = token === undefined ? undefined : await options.verifier.verify(token).catch(() => undefined);
      const account = caller === undefined ? null : ROLE_ACCOUNT.exec(caller.username);
      if (account === null || account[1] !== namespace) {
        if (caller !== undefined) options.log?.("refused a caller that is not a role", { caller: caller.username, kind });
        return void response.writeHead(401, { "www-authenticate": `Bearer realm="formica-credentials", audience="${CREDENTIAL_PROXY_AUDIENCE}"` }).end();
      }
      const role = account[2]!;
      let credential: string;
      try {
        credential = kind === "slack" ? await options.secrets(role).get("slack-bot-token") : await githubToken(role);
      } catch {
        // その役割に秘密が無ければ、その upstream には名乗らせない。
        options.log?.("refused a role without the credential", { role, kind });
        return void response.writeHead(403).end();
      }
      // GitHub への書き込みは、名乗った役割に許されたものだけを通す。App が一つでも、合図を出せるのはその持ち主の役割だけ。
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readBody(request);
      const rest = match[2] ?? "";
      const refused =
        kind === "github" ? githubWriteRefusal(role as Role, request.method ?? "GET", rest, body?.toString("utf8") ?? "")
        : kind === "git" && /\/git-receive-pack$/.test(rest) ? pushRefusal(role as Role, gitBody(body ?? Buffer.alloc(0), request.headers["content-encoding"]))
        : undefined;
      if (refused !== undefined) {
        options.log?.("refused a write", { role, kind, path: rest.split("?")[0], reason: refused });
        return void response.writeHead(403, { "content-type": "application/json" }).end(JSON.stringify({ message: refused }));
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (value === undefined || DROPPED_REQUEST.has(key.toLowerCase())) continue;
        headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      headers.set("authorization", kind === "git" ? `Basic ${Buffer.from(`x-access-token:${credential}`).toString("base64")}` : `Bearer ${credential}`);
      const answer = await call(`${upstream.replace(/\/$/, "")}${rest}${url.search}`, {
        method: request.method ?? "GET",
        headers,
        redirect: "manual",
        ...(body === undefined ? {} : { body }),
      }).catch(() => undefined);
      if (answer === undefined) return void response.writeHead(502).end();
      const out: Record<string, string> = {};
      answer.headers.forEach((value, key) => {
        if (!DROPPED.has(key.toLowerCase())) out[key] = value;
      });
      response.writeHead(answer.status, out);
      if (answer.body !== null) {
        for await (const chunk of answer.body) response.write(chunk);
      }
      response.end();
    })().catch(() => response.headersSent || response.writeHead(500).end());
  });
  return new Promise((resolve) => server.listen(options.port, options.host ?? "127.0.0.1", () => resolve(server)));
}
