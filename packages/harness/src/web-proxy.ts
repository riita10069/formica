import { createServer, type IncomingMessage, type Server } from "node:http";
import { fetchRefusal, type FixedLayerRules, type WebFetcher, type WebPage, type WebSearch, type WebSearchResult } from "@formica/core";
import type { CallerVerifier } from "./mcp-proxy.ts";

/** web の proxy を呼ぶ projected ServiceAccount token の audience。MCP の proxy の token を使い回させない。 */
export const WEB_PROXY_AUDIENCE = "formica-web";

/** 一つのページとして返す上限。モデルに見せるのは web_fetch がさらに区切る。 */
const MAX_PAGE_CHARS = 2_000_000;

async function readJson(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > 64 * 1024) throw new Error("request too large");
    chunks.push(chunk as Buffer);
  }
  const value = JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("not a JSON object");
  return value as Record<string, unknown>;
}

/**
 * web の検索とページの読み取りの proxy。AgentCore を呼ぶ IAM の権限は、この proxy の role だけが持つ。読んでよいサイトの確かめも、
 * 役割の process ではなくここで、固定層の web.fetchDomains に照らして行う。builder の process では Meta が自動で merge できるコードが
 * 動くので、確かめを役割の process に置くと迂回できるから。呼び手は TokenReview で確かめ、許した ServiceAccount だけを通す。
 * 既定では loopback にだけ bind し、Pod では設定で広げても ClusterIP の Service の外には出さない。
 */
export function startWebProxy(options: {
  readonly search: WebSearch;
  readonly fetch: WebFetcher;
  readonly rules: () => FixedLayerRules;
  readonly verifier: CallerVerifier;
  /** 呼べる ServiceAccount。system:serviceaccount:<namespace>:<name> の形。 */
  readonly callers: readonly string[];
  readonly port: number;
  readonly host?: string;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<Server> {
  const reply = (response: import("node:http").ServerResponse, status: number, body: unknown) => {
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
  };
  const server = createServer((request, response) => {
    void (async () => {
      const path = new URL(request.url ?? "/", "http://proxy").pathname;
      // 役割の harness は、session を開く前にここが答えるかを確かめる。名乗りは要らず、何も読まない。
      if (request.method === "GET" && path === "/healthz") return void response.writeHead(200).end("ok");
      if (request.method !== "POST" || (path !== "/search" && path !== "/fetch")) return reply(response, 404, { error: "not found" });
      const header = request.headers.authorization ?? "";
      const caller = header.startsWith("Bearer ") ? await options.verifier.verify(header.slice(7)).catch(() => undefined) : undefined;
      if (caller === undefined) {
        response.writeHead(401, { "www-authenticate": `Bearer realm="formica-web", audience="${WEB_PROXY_AUDIENCE}"` }).end();
        return;
      }
      if (!options.callers.includes(caller.username)) {
        options.log?.("refused a web call", { caller: caller.username });
        return reply(response, 403, { error: "this caller may not use the web" });
      }
      let body: Record<string, unknown>;
      try {
        body = await readJson(request);
      } catch (error) {
        return reply(response, 400, { error: (error as Error).message });
      }
      if (path === "/search") {
        const query = typeof body.query === "string" ? body.query.slice(0, 400) : "";
        if (query.length < 2) return reply(response, 400, { error: "query is required" });
        const domains = Array.isArray(body.domains) ? body.domains.filter((d): d is string => typeof d === "string").slice(0, 10) : undefined;
        const maxResults = typeof body.maxResults === "number" ? body.maxResults : undefined;
        const results = await options.search.search(query, { ...(maxResults === undefined ? {} : { maxResults }), ...(domains === undefined ? {} : { domains }) });
        options.log?.("web search", { caller: caller.username, results: results.length });
        return reply(response, 200, { results });
      }
      const url = typeof body.url === "string" ? body.url : "";
      const domains = options.rules().web?.fetchDomains ?? [];
      const refusal = fetchRefusal(url, domains);
      if (refusal !== undefined) return reply(response, 403, { error: refusal, domains });
      let page: WebPage;
      try {
        page = await options.fetch.fetch(url);
      } catch (error) {
        return reply(response, 502, { error: `Could not read ${url}: ${(error as Error).message}` });
      }
      // 転送のあとの先も、許されたサイトでなければ中身を返さない。
      const landed = fetchRefusal(page.url, domains);
      if (landed !== undefined) return reply(response, 403, { error: `${url} led to ${page.url}: ${landed}`, domains });
      options.log?.("web fetch", { caller: caller.username, host: new URL(page.url).hostname });
      return reply(response, 200, { page: { ...page, text: page.text.slice(0, MAX_PAGE_CHARS) } });
    })().catch((error: unknown) => {
      options.log?.("web proxy failed", { error: String(error) });
      if (!response.headersSent) reply(response, 500, { error: "the web proxy failed" });
    });
  });
  return new Promise((resolve) => server.listen(options.port, options.host ?? "127.0.0.1", () => resolve(server)));
}

/** 役割の process から web の proxy を呼ぶ。token は projected ServiceAccount token を呼ぶたびに読み、kubelet の入れ替えに追いつく。 */
export class WebProxyClient implements WebSearch, WebFetcher {
  readonly #url: string;
  readonly #token: () => string;
  readonly #fetch: typeof fetch;
  /** 読んだページ。web_fetch は offset で続きを読むので、同じページを開くたびにブラウザを立てない。 */
  readonly #pages = new Map<string, { at: number; page: WebPage }>();

  constructor(options: { readonly url: string; readonly token: () => string; readonly fetch?: typeof fetch }) {
    this.#url = options.url.replace(/\/$/, "");
    this.#token = options.token;
    this.#fetch = options.fetch ?? fetch;
  }

  async #post(path: string, body: unknown): Promise<Record<string, unknown>> {
    const response = await this.#fetch(`${this.#url}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${this.#token().trim()}` },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
    const answer = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    if (!response.ok) throw new Error(typeof answer.error === "string" ? answer.error : `the web proxy answered ${response.status}`);
    return answer;
  }

  async search(query: string, options: { readonly maxResults?: number; readonly domains?: readonly string[] } = {}): Promise<readonly WebSearchResult[]> {
    return ((await this.#post("/search", { query, ...options })).results ?? []) as WebSearchResult[];
  }

  async fetch(url: string): Promise<WebPage> {
    const now = Date.now();
    const cached = this.#pages.get(url);
    if (cached !== undefined && now - cached.at < 10 * 60_000) return cached.page;
    const page = (await this.#post("/fetch", { url })).page as WebPage;
    this.#pages.set(url, { at: now, page });
    for (const key of [...this.#pages.keys()].slice(0, Math.max(0, this.#pages.size - 16))) this.#pages.delete(key);
    return page;
  }
}
