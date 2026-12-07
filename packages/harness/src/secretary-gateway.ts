import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { FixedLayerRules, SessionDirectory } from "@formica/core";
import type { Pool } from "pg";
import type { CallerVerifier } from "./mcp-proxy.ts";
import { secretarySession } from "./roles/secretary.ts";
import { chatSince, lastIndex } from "./secretary-store.ts";

/** CLI が作る ServiceAccount token の audience。API server やほかの proxy の token を、ここで使い回させない。 */
export const SECRETARY_AUDIENCE = "formica-secretary";

/** 話す人の ServiceAccount の名前。Kubernetes の名前は小文字なので、login を小文字にする。 */
export const secretaryServiceAccount = (login: string): string => `formica-secretary-${login.toLowerCase()}`;

/**
 * TokenReview が返した利用者名から、固定層の secretary.people の login を引く。ServiceAccount は formica の namespace の
 * formica-secretary-<小文字の login> に限る。当たらなければ undefined。
 */
export function personOf(rules: FixedLayerRules, namespace: string, username: string): string | undefined {
  const prefix = `system:serviceaccount:${namespace}:`;
  if (!username.startsWith(prefix)) return undefined;
  const name = username.slice(prefix.length);
  return (rules.secretary?.people ?? []).find((p) => secretaryServiceAccount(p.github) === name)?.github;
}

/** 発言の大きさの上限。長い貼り付けも受けるが、一つの発言で mailbox の行を膨らませない。 */
const MAX_MESSAGE_BYTES = 200_000;
const MAX_WAIT_MS = 25_000;
const POLL_MS = 1_000;
/** 開いた画面に見せる最近の発言の数と、それを探す記録の行の数。道具の行も数えるので多めに読む。 */
const RECENT_MESSAGES = 20;
const RECENT_ROWS = 400;

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_MESSAGE_BYTES) throw new Error("too large");
    chunks.push(chunk as Buffer);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function send(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  response.end(JSON.stringify(body));
}

/**
 * secretary と話す場所の入口。CLI は kubectl port-forward でこの Pod の loopback に届き、話す人の ServiceAccount の token を
 * Authorization に付ける。token は Kubernetes の TokenReview で確かめ、固定層の secretary.people にいる人の session にだけ
 * 発言を届ける。確かめられない要求はすべて拒む。formica は自分で認証の仕組みを作らない。
 *
 * POST /messages は発言を届け、そのときの記録の最後の番号を返す。GET /messages?after=N は、N より後の発言を待って返す。
 * 返すのは話す人と secretary の発言だけで、道具の呼び出しと結果は返さない。
 */
export function startSecretaryGateway(options: {
  readonly pool: Pool;
  readonly schema: string;
  readonly directory: Pick<SessionDirectory, "create" | "send">;
  readonly rules: () => FixedLayerRules;
  readonly verifier: CallerVerifier;
  readonly namespace: string;
  readonly port: number;
  readonly host?: string;
  readonly log?: (message: string, fields?: Record<string, unknown>) => void;
}): Promise<Server> {
  const authenticate = async (request: IncomingMessage): Promise<string | undefined> => {
    const header = request.headers.authorization ?? "";
    const match = /^Bearer ([A-Za-z0-9._-]{20,8192})$/.exec(header);
    if (match === null) return undefined;
    const caller = await options.verifier.verify(match[1]!).catch((error: unknown) => {
      options.log?.("secretary gateway could not review a token", { error: String(error).slice(0, 300) });
      return undefined;
    });
    return caller === undefined ? undefined : personOf(options.rules(), options.namespace, caller.username);
  };
  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? "/", "http://gateway");
      if (url.pathname !== "/messages") return send(response, 404, { error: "not found" });
      const login = await authenticate(request);
      if (login === undefined) return send(response, 401, { error: "a formica-secretary token of a person the fixed layer names is required" });
      const sessionId = secretarySession(login);
      if (request.method === "POST") {
        let body: { text?: unknown; id?: unknown };
        try {
          body = (await readJson(request)) as typeof body;
        } catch {
          return send(response, 400, { error: "the body must be JSON of at most 200 KB" });
        }
        if (typeof body.text !== "string" || body.text.trim() === "" || typeof body.id !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(body.id)) return send(response, 400, { error: "text and an id of 8 to 64 letters, digits or dashes are required" });
        await options.directory.create({ sessionId, role: "secretary" });
        const after = await lastIndex(options.pool, options.schema, sessionId);
        // 同じ id の発言は一度しか届かない。CLI が送り直しても、会話に二度は入らない。
        await options.directory.send(`chat:${body.id}`, sessionId, { kind: "submit", requestId: `chat:${body.id}`, content: body.text });
        options.log?.("secretary gateway delivered a message", { sessionId });
        return send(response, 202, { after });
      }
      if (request.method === "GET" && !url.searchParams.has("after")) {
        // 開いたばかりの画面に、最近の発言を見せる。
        const last = await lastIndex(options.pool, options.schema, sessionId);
        const recent = await chatSince(options.pool, options.schema, sessionId, Math.max(-1, last - RECENT_ROWS), RECENT_ROWS + 1);
        return send(response, 200, { messages: recent.messages.slice(-RECENT_MESSAGES), next: last });
      }
      if (request.method === "GET") {
        const after = Number(url.searchParams.get("after"));
        const wait = Math.min(Number(url.searchParams.get("wait") ?? "0") * 1000, MAX_WAIT_MS);
        if (!Number.isInteger(after) || after < -1 || !(wait >= 0)) return send(response, 400, { error: "after must be an integer of -1 or more and wait a number of seconds" });
        const until = Date.now() + wait;
        // 道具の行だけが増えたときも、読んだところまで進めて待つ。
        let cursor = after;
        for (;;) {
          const found = await chatSince(options.pool, options.schema, sessionId, cursor);
          cursor = found.next;
          if (found.messages.length > 0 || Date.now() >= until || request.destroyed) return send(response, 200, { messages: found.messages, next: cursor });
          await new Promise((resolve) => setTimeout(resolve, POLL_MS));
        }
      }
      return send(response, 405, { error: "use GET or POST" });
    })().catch((error: unknown) => {
      options.log?.("secretary gateway failed a request", { error: String(error).slice(0, 300) });
      if (!response.headersSent) send(response, 500, { error: "the gateway failed" });
    });
  });
  // loopback にだけ bind する。CLI は kubectl port-forward で届くので、Service も Pod の外の口も作らない。
  return new Promise((resolve) => server.listen(options.port, options.host ?? "127.0.0.1", () => resolve(server)));
}
