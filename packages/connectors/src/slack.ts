import type { FormicaEvent } from "@formica/core";
import WebSocket from "ws";

/**
 * Slack の Web API のうち formica が使う範囲。base URL を変えれば mock-slack にも本物にもつながる。
 * 投稿は信頼ポリシーで許したスレッドへの返信と、週に一度の進捗と、相談のスレッドだけ。
 */
export class SlackClient {
  readonly #baseUrl: string;
  readonly #token: () => Promise<string>;

  constructor(options: { readonly baseUrl: string; readonly token: () => Promise<string> }) {
    this.#baseUrl = options.baseUrl.replace(/\/$/, "");
    this.#token = options.token;
  }

  async call<T extends { ok: boolean; error?: string }>(method: string, body: Record<string, unknown>, token?: string): Promise<T> {
    const response = await fetch(`${this.#baseUrl}/${method}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token ?? (await this.#token())}`, "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    });
    const result = (await response.json()) as T;
    if (!result.ok) throw new Error(`Slack ${method} failed: ${result.error ?? response.status}`);
    return result;
  }

  postMessage(message: { channel: string; text: string; thread_ts?: string }) {
    return this.call<{ ok: boolean; ts: string; channel: string }>("chat.postMessage", message);
  }
}

interface SocketEnvelope {
  envelope_id?: string;
  type: string;
  payload?: { event_id?: string; event?: Record<string, unknown> };
}

/**
 * Slack の Socket Mode。formica から外へ WebSocket をつなぐので、イベントを受けるのに公開の口が要らない。
 * 受けた envelope はすぐに ack し、Slack が同じものを送り直さないようにする。
 */
export class SlackSocketMode {
  readonly #client: SlackClient;
  readonly #appToken: () => Promise<string>;
  #socket: WebSocket | undefined;
  #stopped = false;

  constructor(client: SlackClient, appToken: () => Promise<string>) {
    this.#client = client;
    this.#appToken = appToken;
  }

  async start(onEvent: (event: FormicaEvent, raw: Record<string, unknown>) => Promise<void>): Promise<void> {
    const opened = await this.#client.call<{ ok: boolean; url: string }>("apps.connections.open", {}, await this.#appToken());
    const socket = new WebSocket(opened.url);
    this.#socket = socket;
    socket.on("message", (data: WebSocket.RawData) => {
      const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8");
      const envelope = JSON.parse(text) as SocketEnvelope;
      if (envelope.envelope_id !== undefined) socket.send(JSON.stringify({ envelope_id: envelope.envelope_id }));
      if (envelope.type !== "events_api" || envelope.payload?.event === undefined) return;
      const event = normalizeSlack(envelope.payload.event_id ?? envelope.envelope_id ?? "", envelope.payload.event, new Date().toISOString());
      if (event !== undefined) void onEvent(event, envelope.payload.event);
    });
    socket.on("close", () => {
      // Slack は接続を定期的に切り替えるので、止めていなければつなぎ直す。
      if (!this.#stopped) setTimeout(() => void this.start(onEvent).catch(() => undefined), 1_000);
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
  }

  stop(): void {
    this.#stopped = true;
    this.#socket?.close();
  }
}

/** Slack のイベントをそろえる。formica 自身の bot の発言は自分への反応ではないので落とす。 */
export function normalizeSlack(eventId: string, event: Record<string, unknown>, now: string): FormicaEvent | undefined {
  const type = event.type as string;
  if (type === "message") {
    if (event.bot_id !== undefined || event.subtype !== undefined) return undefined;
    const channel = event.channel as string;
    const thread = (event.thread_ts as string | undefined) ?? (event.ts as string);
    return {
      id: `slack:${eventId}`,
      source: "slack",
      type: event.thread_ts === undefined ? "slack.message" : "slack.thread_reply",
      occurredAt: now,
      actor: { kind: "person", slack: event.user as string },
      refs: { channel, thread },
    };
  }
  // formica を名指した発言。Slack は同じ発言を message としても送るが、名指しかどうかは bot の ID を知らない正規化では
  // 見分けられないので、別のイベントとして受ける。formica が関わったスレッドとみなせるのは、これを起点にしたものだけ。
  if (type === "app_mention") {
    const channel = event.channel as string;
    return {
      id: `slack:${eventId}`,
      source: "slack",
      type: "slack.app_mention",
      occurredAt: now,
      actor: { kind: "person", slack: event.user as string },
      refs: { channel, thread: (event.thread_ts as string | undefined) ?? (event.ts as string) },
    };
  }
  if (type === "reaction_added") {
    const item = event.item as { channel?: string; ts?: string } | undefined;
    return {
      id: `slack:${eventId}`,
      source: "slack",
      type: `slack.reaction.${String(event.reaction)}`,
      occurredAt: now,
      actor: { kind: "person", slack: event.user as string },
      refs: { ...(item?.channel === undefined ? {} : { channel: item.channel }), ...(item?.ts === undefined ? {} : { thread: item.ts }) },
    };
  }
  return undefined;
}

/** 本文として渡すのは message の text だけ。 */
export const slackBody = (event: Record<string, unknown>): string | undefined =>
  typeof event.text === "string" ? event.text : undefined;
