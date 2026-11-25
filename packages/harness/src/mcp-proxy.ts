import { createServer, type IncomingMessage, type Server } from "node:http";
import * as k8s from "@kubernetes/client-node";
import type { SecretSource } from "@formica/core";

/** proxy を呼べる者を確かめる。確かめられなければ undefined を返し、proxy は拒む。 */
export interface CallerVerifier {
  verify(token: string): Promise<{ readonly username: string } | undefined>;
}

/** 呼び手の projected ServiceAccount token に付ける audience。ほかの用途の token を proxy で使い回させない。 */
export const MCP_PROXY_AUDIENCE = "formica-mcp-proxy";

/**
 * Kubernetes の TokenReview で呼び手の ServiceAccount を確かめる。formica は自分で認証の仕組みを作らず、
 * Kubernetes が発行して署名した token を Kubernetes に確かめさせる。
 */
export class TokenReviewVerifier implements CallerVerifier {
  readonly #api: k8s.AuthenticationV1Api;
  readonly #audience: string;

  constructor(config: k8s.KubeConfig = defaultConfig(), audience: string = MCP_PROXY_AUDIENCE) {
    this.#api = config.makeApiClient(k8s.AuthenticationV1Api);
    this.#audience = audience;
  }

  async verify(token: string): Promise<{ username: string } | undefined> {
    const review = await this.#api.createTokenReview({ body: { apiVersion: "authentication.k8s.io/v1", kind: "TokenReview", spec: { token, audiences: [this.#audience] } } });
    const status = review.status;
    if (status?.authenticated !== true || !(status.audiences ?? []).includes(this.#audience)) return undefined;
    return status.user?.username === undefined ? undefined : { username: status.user.username };
  }
}

function defaultConfig(): k8s.KubeConfig {
  const config = new k8s.KubeConfig();
  config.loadFromDefault();
  return config;
}

export interface ProxiedServer {
  readonly name: string;
  /** 本物の MCP サーバーの URL。 */
  readonly upstream: string;
  /** upstream に渡すトークンの Secret の名前。proxy の Pod にだけつながる。 */
  readonly tokenSecret: string;
  /** このサーバーを呼べる ServiceAccount。system:serviceaccount:<namespace>:<name> の形。 */
  readonly callers: readonly string[];
}

// content-encoding も落とす。fetch は圧縮された応答を展開して渡すので、そのまま写すと受け手が平文を解こうとして壊れる。
const DROPPED = new Set(["authorization", "host", "cookie", "connection", "content-length", "content-encoding", "transfer-encoding", "keep-alive", "upgrade"]);

async function readBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks);
}

/**
 * 認証情報が要る MCP サーバーの前に置く proxy。harness も sandbox もトークンを持たず、proxy だけが Secrets Manager から
 * 取り出したトークンを付けて upstream に渡す。Managed Agents の vault と proxy の形に合わせた。
 * 呼び手は TokenReview で確かめ、サーバーごとに許した ServiceAccount だけを通す。確かめられない要求はすべて拒む。
 * 既定では loopback にだけ bind し、Pod では設定で広げても ClusterIP の Service の外には出さない。
 */
export function startMcpProxy(options: {
  readonly servers: readonly ProxiedServer[];
  readonly secrets: SecretSource;
  readonly verifier: CallerVerifier;
  readonly port: number;
  readonly host?: string;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<Server> {
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://proxy");
      const match = /^\/servers\/([a-z][a-z0-9-]*)(\/.*)?$/.exec(url.pathname);
      const target = options.servers.find((s) => s.name === match?.[1]);
      if (match === null || target === undefined) {
        response.writeHead(404).end();
        return;
      }
      const header = request.headers.authorization ?? "";
      const caller = header.startsWith("Bearer ") ? await options.verifier.verify(header.slice(7)).catch(() => undefined) : undefined;
      if (caller === undefined) {
        response.writeHead(401, { "www-authenticate": `Bearer realm="formica-mcp-proxy", audience="${MCP_PROXY_AUDIENCE}"` }).end();
        return;
      }
      if (!target.callers.includes(caller.username)) {
        options.log?.("refused an MCP call", { server: target.name, caller: caller.username });
        response.writeHead(403).end();
        return;
      }
      const headers = new Headers();
      for (const [key, value] of Object.entries(request.headers)) {
        if (value === undefined || DROPPED.has(key.toLowerCase())) continue;
        headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      headers.set("authorization", `Bearer ${await options.secrets.get(target.tokenSecret)}`);
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await readBody(request);
      const upstream = await fetch(`${target.upstream.replace(/\/$/, "")}${match[2] ?? ""}${url.search}`, {
        method: request.method ?? "GET",
        headers,
        ...(body === undefined ? {} : { body }),
      }).catch(() => undefined);
      if (upstream === undefined) {
        response.writeHead(502).end();
        return;
      }
      const out: Record<string, string> = {};
      upstream.headers.forEach((value, key) => {
        if (!DROPPED.has(key.toLowerCase())) out[key] = value;
      });
      response.writeHead(upstream.status, out);
      // Streamable HTTP の応答は SSE で続くことがあるので、届いた順にそのまま流す。
      if (upstream.body !== null) {
        for await (const chunk of upstream.body) response.write(chunk);
      }
      response.end();
    })().catch(() => response.headersSent || response.writeHead(500).end());
  });
  return new Promise((resolve) => server.listen(options.port, options.host ?? "127.0.0.1", () => resolve(server)));
}

/** harness から proxy を呼ぶときに、projected token をその都度読んで付ける fetch。token は kubelet が定期的に入れ替える。 */
export function proxyFetch(tokenFile: string, read: (path: string) => string): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set("authorization", `Bearer ${read(tokenFile).trim()}`);
    return fetch(input, { ...init, headers });
  };
}
