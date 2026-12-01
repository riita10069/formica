import type { FormicaEvent } from "@formica/core";
import WebSocket from "ws";

/**
 * Slack の Web API のうち formica が使う範囲。base URL を変えれば mock-slack にも本物にもつながる。
 * 投稿は信頼ポリシーで許したスレッドへの返信と、週に一度の進捗と、相談のスレッドだけ。
 */
export class SlackClient {
  readonly #baseUrl: string;
  readonly #token: () => Promise<string>;
  readonly #headers: () => Readonly<Record<string, string>>;

  /** headers は要求ごとに足す頭。harness は、どの session の要求かを認証の proxy に伝えるのに使う。 */
  constructor(options: { readonly baseUrl: string; readonly token: () => Promise<string>; readonly headers?: () => Readonly<Record<string, string>> }) {
    this.#baseUrl = options.baseUrl.replace(/\/$/, "");
    this.#token = options.token;
    this.#headers = options.headers ?? (() => ({}));
  }

  async call<T extends { ok: boolean; error?: string }>(method: string, body: Record<string, unknown>, token?: string): Promise<T> {
    const response = await fetch(`${this.#baseUrl}/${method}`, {
      method: "POST",
      headers: { ...this.#headers(), authorization: `Bearer ${token ?? (await this.#token())}`, "content-type": "application/json; charset=utf-8" },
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
 * イベントの envelope は取り込み終えてから ack する。取り込みに失敗したら ack せず、Slack が送り直すのを待つ。
 * 接続が切れたら、つながるまで間を空けながらつなぎ直す。
 */
export class SlackSocketMode {
  readonly #client: SlackClient;
  readonly #appToken: () => Promise<string>;
  #socket: WebSocket | undefined;
  #stopped = false;
  /** つなぎ直しの途中かどうか。つなぎ直しは一つだけが受け持ち、失敗した接続の close から二つ目を始めない。 */
  #reconnecting = false;
  readonly #onError: (error: unknown) => void;
  readonly #retryMs: number;

  constructor(client: SlackClient, appToken: () => Promise<string>, options: { readonly onError?: (error: unknown) => void; readonly retryMs?: number } = {}) {
    this.#client = client;
    this.#appToken = appToken;
    this.#onError = options.onError ?? (() => undefined);
    this.#retryMs = options.retryMs ?? 1_000;
  }

  async start(onEvent: (event: FormicaEvent, raw: Record<string, unknown>) => Promise<void>): Promise<void> {
    const opened = await this.#client.call<{ ok: boolean; url: string }>("apps.connections.open", {}, await this.#appToken());
    const socket = new WebSocket(opened.url);
    this.#socket = socket;
    const ack = (id: string | undefined) => {
      if (id !== undefined && socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ envelope_id: id }));
    };
    socket.on("message", (data: WebSocket.RawData) => {
      void (async () => {
        const text = Array.isArray(data) ? Buffer.concat(data).toString("utf8") : Buffer.from(data as ArrayBuffer).toString("utf8");
        const envelope = JSON.parse(text) as SocketEnvelope;
        if (envelope.type !== "events_api" || envelope.payload?.event === undefined) return ack(envelope.envelope_id);
        const event = normalizeSlack(envelope.payload.event_id ?? envelope.envelope_id ?? "", envelope.payload.event, new Date().toISOString());
        if (event !== undefined) await onEvent(event, envelope.payload.event);
        ack(envelope.envelope_id);
      })().catch(this.#onError);
    });
    // 開いたあとの誤りも受ける。受け手が無いと process ごと落ちる。誤りのあとは close が来て、つなぎ直す。
    socket.on("error", this.#onError);
    socket.on("close", () => {
      // Slack は接続を定期的に切り替えるので、止めていなければつなぎ直す。
      if (!this.#stopped && !this.#reconnecting && this.#socket === socket) {
        this.#reconnecting = true;
        this.#reconnect(onEvent, this.#retryMs);
      }
    });
    await new Promise<void>((resolve, reject) => {
      socket.once("open", () => resolve());
      socket.once("error", reject);
    });
  }

  /**
   * つながるまで試し続ける形で始める。最初の接続が失敗しても投げず、間を倍にしながらつなぎ直す。Slack が落ちているだけで、
   * ほかの送信元の取り込みまで止めないようにする。
   */
  begin(onEvent: (event: FormicaEvent, raw: Record<string, unknown>) => Promise<void>): void {
    this.#reconnecting = true;
    this.start(onEvent).then(
      () => {
        this.#reconnecting = false;
      },
      (error: unknown) => {
        this.#onError(error);
        this.#reconnect(onEvent, this.#retryMs);
      },
    );
  }

  /** つながるまで、間を倍にしながら試し続ける。一度失敗しただけで、Slack のイベントを受けなくならないようにする。 */
  #reconnect(onEvent: (event: FormicaEvent, raw: Record<string, unknown>) => Promise<void>, delayMs: number): void {
    setTimeout(() => {
      if (this.#stopped) {
        this.#reconnecting = false;
        return;
      }
      this.start(onEvent).then(
        () => {
          this.#reconnecting = false;
        },
        (error: unknown) => {
          this.#onError(error);
          this.#reconnect(onEvent, Math.min(delayMs * 2, 60_000));
        },
      );
    }, delayMs);
  }

  stop(): void {
    this.#stopped = true;
    this.#socket?.close();
  }
}

const POSITIVE = new Set(["+1", "thumbsup", "white_check_mark", "heavy_check_mark", "tada", "heart"]);
const NEGATIVE = new Set(["-1", "thumbsdown", "x", "no_entry", "rotating_light"]);

/** reaction の名前を、賛成、反対、それ以外のどれかにする。名前そのものは外に出さない。 */
export const reactionKind = (name: string): "positive" | "negative" | "other" =>
  POSITIVE.has(name.replace(/::skin-tone-\d$/, "")) ? "positive" : NEGATIVE.has(name.replace(/::skin-tone-\d$/, "")) ? "negative" : "other";

/**
 * 人が書いた発言として受ける subtype。添付付きの発言 (file_share) と、スレッドの返信をチャンネルにも出したもの
 * (thread_broadcast) は、人の発言そのもの。編集、削除、参加のような system の subtype は人の新しい発言ではないので落とす。
 */
const PERSON_SUBTYPES = new Set(["file_share", "thread_broadcast"]);

/** Slack のイベントをそろえる。formica 自身の bot の発言は自分への反応ではないので落とす。 */
export function normalizeSlack(eventId: string, event: Record<string, unknown>, now: string): FormicaEvent | undefined {
  const type = event.type as string;
  if (type === "message") {
    if (event.bot_id !== undefined || (event.subtype !== undefined && !PERSON_SUBTYPES.has(event.subtype as string))) return undefined;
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
      // reaction の名前は誰でも作れる custom emoji なので、そのまま type に入れると、信頼しない人の言葉が見出しや集計に出る。
      // 決まった名前だけを、賛成と反対とそれ以外の三つに分ける。
      type: `slack.reaction.${reactionKind(String(event.reaction))}`,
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
