import { randomUUID } from "node:crypto";
import type { Server } from "node:http";
import { WebSocketServer, type WebSocket } from "ws";
import { authorized, Router, unauthorized } from "./http.ts";

export interface MockSlackOptions {
  /** formica の bot token。chat.postMessage に要る。 */
  readonly botToken: string;
  /** Socket Mode の app-level token。apps.connections.open に要る。 */
  readonly appToken: string;
  readonly adminToken: string;
  readonly botUserId: string;
}

export interface Posted {
  readonly channel: string;
  readonly text: string;
  readonly thread_ts?: string;
  readonly ts: string;
}

/**
 * mock-slack。Web API の chat.postMessage と apps.connections.open、Socket Mode の WebSocket を本物と同じ形で持つ。
 * 差し込んだイベントは events_api の envelope で送り、formica の ack を待つ。投稿はすべて記録する。
 */
export class MockSlack {
  readonly #options: MockSlackOptions;
  readonly posted: Posted[] = [];
  readonly acked: string[] = [];
  #refuse = 0;
  readonly #sockets = new Set<WebSocket>();
  readonly #tickets = new Set<string>();
  #server: Server | undefined;
  #seq = 1;
  #url = "";

  constructor(options: MockSlackOptions) {
    this.#options = options;
  }

  get connected(): number {
    return this.#sockets.size;
  }

  /** 人の発言を差し込む。thread_ts を付ければスレッドへの返信になる。 */
  inject(event: { user: string; text: string; channel: string; thread_ts?: string; type?: string; reaction?: string }): string {
    const ts = `${Math.floor(Date.now() / 1000)}.${String(this.#seq++).padStart(6, "0")}`;
    const envelopeId = randomUUID();
    const payload = {
      event_id: `Ev${envelopeId.replace(/-/g, "").slice(0, 10)}`,
      event:
        event.type === "reaction_added"
          ? { type: "reaction_added", user: event.user, reaction: event.reaction, item: { channel: event.channel, ts: event.thread_ts } }
          : { type: "message", user: event.user, text: event.text, channel: event.channel, ts, ...(event.thread_ts === undefined ? {} : { thread_ts: event.thread_ts }) },
    };
    for (const socket of this.#sockets) socket.send(JSON.stringify({ envelope_id: envelopeId, type: "events_api", payload }));
    // 本物の Slack と同じく、bot を名指した発言は app_mention としても届ける。
    if (event.type !== "reaction_added" && event.text.includes(`<@${this.#options.botUserId}>`)) {
      const mentionId = randomUUID();
      const mention = { event_id: `Ev${mentionId.replace(/-/g, "").slice(0, 10)}`, event: { ...payload.event, type: "app_mention" } };
      for (const socket of this.#sockets) socket.send(JSON.stringify({ envelope_id: mentionId, type: "events_api", payload: mention }));
    }
    return ts;
  }

  async listen(port: number, host = "127.0.0.1"): Promise<Server> {
    const { botToken, appToken, adminToken } = this.#options;
    const router = new Router()
      .on("POST", "/api/chat.postMessage", (request) => {
        if (!authorized(request.headers, botToken)) return { status: 200, body: { ok: false, error: "invalid_auth" } };
        const message = request.json<{ channel: string; text: string; thread_ts?: string }>();
        const ts = `${Math.floor(Date.now() / 1000)}.${String(this.#seq++).padStart(6, "0")}`;
        this.posted.push({ ...message, ts });
        return { status: 200, body: { ok: true, channel: message.channel, ts } };
      })
      .on("POST", "/api/apps.connections.open", (request) => {
        if (!authorized(request.headers, appToken)) return { status: 200, body: { ok: false, error: "invalid_auth" } };
        const ticket = randomUUID();
        this.#tickets.add(ticket);
        // 0.0.0.0 で待ち受ける cluster の中の mock は、待ち受けた住所では届かない。呼び手が使った Host に返す。
        const asked = request.headers.host;
        const base = asked !== undefined && /^[A-Za-z0-9.-]+(:[0-9]{1,5})?$/.test(asked) ? `ws://${asked}` : this.#url;
        return { status: 200, body: { ok: true, url: `${base}/socket?ticket=${ticket}` } };
      })
      .on("POST", "/_mock/events", (request) => {
        if (!authorized(request.headers, adminToken)) return unauthorized;
        return { status: 201, body: { ts: this.inject(request.json()) } };
      })
      .on("GET", "/_mock/posted", (request) => (authorized(request.headers, adminToken) ? { status: 200, body: this.posted } : unauthorized));
    this.#server = await router.listen(port, host);
    const address = this.#server.address() as { port: number };
    this.#url = `ws://${host}:${address.port}`;
    const wss = new WebSocketServer({ noServer: true });
    this.#server.on("upgrade", (request, socket, head) => {
      const ticket = new URL(request.url ?? "/", "http://mock").searchParams.get("ticket") ?? "";
      // 一度だけ使える ticket を持たない接続は受けない。障害を真似るときも、決めた回数だけ接続を断る。
      if (!this.#tickets.delete(ticket) || this.#refuse-- > 0) {
        socket.destroy();
        return;
      }
      wss.handleUpgrade(request, socket, head, (ws) => {
        this.#sockets.add(ws);
        ws.on("message", (data: Buffer) => this.acked.push((JSON.parse(data.toString("utf8")) as { envelope_id: string }).envelope_id));
        ws.on("close", () => this.#sockets.delete(ws));
        ws.send(JSON.stringify({ type: "hello" }));
      });
    });
    return this.#server;
  }

  /** 次の n 回の接続を断る。Slack の障害の間に、つなぎ直しが失敗するのを真似る。 */
  refuseConnections(n: number): void {
    this.#refuse = n;
  }

  /** Slack が接続を切り替えるときのように、つながっている WebSocket をすべて切る。 */
  disconnect(): void {
    for (const socket of this.#sockets) socket.terminate();
  }

  async close(): Promise<void> {
    for (const socket of this.#sockets) socket.close();
    await new Promise<void>((resolve) => (this.#server === undefined ? resolve() : this.#server.close(() => resolve())));
  }
}
