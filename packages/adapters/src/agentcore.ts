import { Sha256 } from "@aws-crypto/sha256-js";
import { BedrockAgentCoreClient, InvokeWebSearchCommand, StartBrowserSessionCommand, StopBrowserSessionCommand } from "@aws-sdk/client-bedrock-agentcore";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import { htmlText, type WebFetcher, type WebPage, type WebSearch, type WebSearchResult } from "@formica/core";
import WebSocket from "ws";

/** AgentCore の組み込みの検索の ID。リソースを作らずに呼べる。 */
export const WEB_SEARCH_ID = "web-search.v1";
/** AgentCore の組み込みのブラウザの ID。 */
export const SYSTEM_BROWSER = "aws.browser.v1";

/**
 * AgentCore Web Search の InvokeWebSearch で検索する。問い合わせは Amazon が持つ索引に送られ、ほかの検索エンジンには渡らない。
 * 使えるリージョンは限られるので、clientRegion で Web Search のあるリージョンを選ぶ。
 */
export class AgentCoreWebSearch implements WebSearch {
  readonly #client: BedrockAgentCoreClient;

  constructor(options: { readonly region: string; readonly client?: BedrockAgentCoreClient }) {
    this.#client = options.client ?? new BedrockAgentCoreClient({ region: options.region });
  }

  async search(query: string, options: { readonly maxResults?: number; readonly domains?: readonly string[] } = {}): Promise<readonly WebSearchResult[]> {
    const out = await this.#client.send(
      new InvokeWebSearchCommand({
        webSearchId: WEB_SEARCH_ID,
        searchQuery: query,
        maxResults: Math.min(Math.max(options.maxResults ?? 8, 1), 25),
        ...(options.domains === undefined || options.domains.length === 0 ? {} : { filters: { domainFilter: { include: [...options.domains] } } }),
      }),
    );
    return (out.results ?? []).map((r) => ({
      text: r.text ?? "",
      ...(r.title === undefined ? {} : { title: r.title }),
      ...(r.url === undefined ? {} : { url: r.url }),
      ...(r.publishedAt === undefined ? {} : { publishedAt: r.publishedAt.toISOString() }),
    }));
  }
}

/** CDP の一往復。id で返事を待ち、event は listener に渡す。 */
class Cdp {
  readonly #ws: WebSocket;
  #next = 1;
  readonly #waiting = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  readonly #events: ((method: string, params: Record<string, unknown>, sessionId?: string) => void)[] = [];

  constructor(ws: WebSocket) {
    this.#ws = ws;
    ws.on("message", (data: Buffer) => {
      const message = JSON.parse(data.toString("utf8")) as { id?: number; result?: Record<string, unknown>; error?: { message: string }; method?: string; params?: Record<string, unknown>; sessionId?: string };
      if (message.id !== undefined) {
        const waiter = this.#waiting.get(message.id);
        this.#waiting.delete(message.id);
        if (message.error !== undefined) waiter?.reject(new Error(message.error.message));
        else waiter?.resolve(message.result ?? {});
      } else if (message.method !== undefined) {
        for (const listener of this.#events) listener(message.method, message.params ?? {}, message.sessionId);
      }
    });
    ws.on("close", () => {
      for (const waiter of this.#waiting.values()) waiter.reject(new Error("the browser stream closed"));
      this.#waiting.clear();
    });
  }

  send(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<Record<string, unknown>> {
    const id = this.#next++;
    return new Promise((resolve, reject) => {
      this.#waiting.set(id, { resolve, reject });
      this.#ws.send(JSON.stringify({ id, method, params, ...(sessionId === undefined ? {} : { sessionId }) }));
    });
  }

  /** どの session の event も受け続ける。 */
  onAny(method: string, listener: (params: Record<string, unknown>, sessionId?: string) => void): void {
    this.#events.push((m, p, s) => {
      if (m === method) listener(p, s);
    });
  }

  /** event を受け続ける。 */
  on(method: string, sessionId: string, listener: (params: Record<string, unknown>) => void): void {
    this.#events.push((m, p, s) => {
      if (m === method && s === sessionId) listener(p);
    });
  }

  once(method: string, sessionId: string, timeoutMs: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, timeoutMs);
      this.#events.push((m, _p, s) => {
        if (m === method && s === sessionId) {
          clearTimeout(timer);
          resolve();
        }
      });
    });
  }
}

/** ページから取り出す本文。JavaScript で描いたページも、描き終わった DOM から読む。 */
const READ_PAGE = "JSON.stringify({ url: location.href, title: document.title, text: document.body ? document.body.innerText : '' })";

/**
 * AgentCore Browser でページを開いて本文を読む。ブラウザは AWS の管理する環境で動き、formica の web の proxy は VPC の interface
 * endpoint で AgentCore につなぐので、DNS の firewall の外のサイトも、cluster からインターネットに出ずに読める。一ページごとに session を開き、読み終われば必ず閉じる。閉じ忘れても sessionTimeoutSeconds で終わる。
 */
export class AgentCoreBrowserFetcher implements WebFetcher {
  readonly #region: string;
  readonly #client: BedrockAgentCoreClient;
  readonly #timeoutMs: number;
  readonly #check: ((url: string) => string | undefined) | undefined;
  readonly #open: (sessionId: string) => Promise<WebSocket>;

  /**
   * check を渡すと、ページの文書と、その転送の先と frame を、ブラウザが送る前に一つずつ確かめ、断った先には要求を送らせない。
   * 読み終えたあとで確かめるのでは、URL に詰めたものが許していないサイトにもう届いている。
   */
  constructor(options: {
    readonly region: string;
    readonly client?: BedrockAgentCoreClient;
    readonly timeoutMs?: number;
    readonly check?: (url: string) => string | undefined;
    /** 自動操作の stream を開く。試験では偽の CDP の server につなぐ。 */
    readonly connect?: (sessionId: string) => Promise<WebSocket>;
  }) {
    this.#region = options.region;
    this.#client = options.client ?? new BedrockAgentCoreClient({ region: options.region });
    this.#timeoutMs = options.timeoutMs ?? 30_000;
    this.#check = options.check;
    this.#open = options.connect ?? ((sessionId) => this.#connect(sessionId));
  }

  async fetch(url: string): Promise<WebPage> {
    const started = await this.#client.send(new StartBrowserSessionCommand({ browserIdentifier: SYSTEM_BROWSER, name: `formica-${Date.now()}`, sessionTimeoutSeconds: 300 }));
    const sessionId = started.sessionId!;
    try {
      const ws = await this.#open(sessionId);
      try {
        const cdp = new Cdp(ws);
        const { targetId } = (await cdp.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
        const { sessionId: page } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
        let refused: string | undefined;
        const check = this.#check;
        if (check !== undefined) {
          // ページのすべての要求を一つずつ止める。文書だけを止めると、許したサイトに置かれた第三者のページの script が、URL に
          // 詰めた中身を画像や fetch の要求で許していないサイトへ送れる。許していない先への文書のほかの要求は黙って断り、ページは
          // 描ける分だけ描く。script も動かさない。止められない WebSocket で外へ送らせないためで、読むのは文書の文章だけだから。
          const guard = async (session: string) => {
            cdp.on("Fetch.requestPaused", session, (params) => {
              const requestId = params.requestId as string;
              const target = (params.request as { url?: string } | undefined)?.url ?? "";
              // data: と blob: はページの中にあるもので、外へは出ない。
              const refusal = /^(?:data|blob):/i.test(target) ? undefined : check(target);
              if (refusal === undefined) {
                void cdp.send("Fetch.continueRequest", { requestId }, session).catch(() => undefined);
                return;
              }
              if (params.resourceType === "Document") refused ??= `${target}: ${refusal}`;
              void cdp.send("Fetch.failRequest", { requestId, errorReason: "BlockedByClient" }, session).catch(() => undefined);
            });
            await cdp.send("Emulation.setScriptExecutionDisabled", { value: true }, session);
            await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*", requestStage: "Request" }] }, session);
            // 別の process で動く iframe と、ページが開く popup の target も、走り出す前に同じ止め方を掛ける。
            await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, session);
          };
          cdp.onAny("Target.attachedToTarget", (params) => {
            const child = params.sessionId as string | undefined;
            if (child === undefined) return;
            void guard(child)
              .catch(() => undefined)
              .finally(() => void cdp.send("Runtime.runIfWaitingForDebugger", {}, child).catch(() => undefined));
          });
          // popup はページの外の新しい target になるので、ブラウザの側でも自動で attach する。
          await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
          await guard(page);
        }
        await cdp.send("Page.enable", {}, page);
        const loaded = cdp.once("Page.loadEventFired", page, this.#timeoutMs);
        await cdp.send("Page.navigate", { url }, page);
        await loaded;
        if (refused !== undefined) throw new Error(`the browser was not let open ${refused}`);
        const evaluated = (await cdp.send("Runtime.evaluate", { expression: READ_PAGE, returnByValue: true }, page)) as { result?: { value?: string } };
        const read = JSON.parse(evaluated.result?.value ?? "{}") as { url?: string; title?: string; text?: string };
        return { url: read.url ?? url, text: read.text ?? "", ...(read.title === undefined || read.title === "" ? {} : { title: read.title }) };
      } finally {
        ws.close();
      }
    } finally {
      await this.#client.send(new StopBrowserSessionCommand({ browserIdentifier: SYSTEM_BROWSER, sessionId })).catch(() => undefined);
    }
  }

  /** 自動操作の stream に SigV4 で署名してつなぐ。認証情報は Pod Identity から取り、手元では既定の provider の鎖から取る。 */
  async #connect(sessionId: string): Promise<WebSocket> {
    const host = `bedrock-agentcore.${this.#region}.amazonaws.com`;
    const path = `/browser-streams/${SYSTEM_BROWSER}/sessions/${sessionId}/automation`;
    const signer = new SignatureV4({ service: "bedrock-agentcore", region: this.#region, credentials: defaultProvider(), sha256: Sha256 });
    const signed = await signer.sign(new HttpRequest({ protocol: "wss:", hostname: host, path, method: "GET", headers: { host } }));
    const ws = new WebSocket(`wss://${host}${path}`, { headers: signed.headers });
    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("error", reject);
    });
    return ws;
  }
}

/**
 * Node の fetch で読む。手元と mock の環境で使う。本番の VPC は DNS の firewall で外の名前を引けないので、AgentCore Browser を使う。
 * 転送の先も、呼ぶ側が渡す check で一つずつ確かめる。
 */
export class HttpFetcher implements WebFetcher {
  readonly #check: (url: string) => string | undefined;
  readonly #fetch: typeof fetch;

  constructor(options: { readonly check: (url: string) => string | undefined; readonly fetch?: typeof fetch }) {
    this.#check = options.check;
    this.#fetch = options.fetch ?? fetch;
  }

  async fetch(url: string): Promise<WebPage> {
    let current = url;
    for (let hop = 0; hop < 5; hop++) {
      const refusal = this.#check(current);
      if (refusal !== undefined) throw new Error(refusal);
      const response = await this.#fetch(current, { redirect: "manual", signal: AbortSignal.timeout(20_000), headers: { "user-agent": "formica" } });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location !== null) {
        current = new URL(location, current).toString();
        continue;
      }
      if (!response.ok) throw new Error(`${current} answered ${response.status}`);
      const type = response.headers.get("content-type") ?? "";
      const body = (await response.text()).slice(0, 2_000_000);
      if (type.includes("html")) return { url: current, ...htmlText(body) };
      if (type.startsWith("text/") || type.includes("json") || type.includes("xml") || type === "") return { url: current, text: body };
      throw new Error(`${current} is ${type}, not text`);
    }
    throw new Error(`${url} redirected too many times`);
  }
}
