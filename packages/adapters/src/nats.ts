import type { Bus, Delivery, FormicaEvent, ReplayOptions } from "@formica/core";
import { AckPolicy, connect, DeliverPolicy, type JetStreamClient, type JetStreamManager, type NatsConnection } from "nats";

/**
 * NATS JetStream で formica の bus を実装する。EventBridge と SQS から移すときの差し替え先。
 * stream に残したイベントを、開始時刻を指定した consumer で読み直せるので、再生も同じ契約で使える。
 */
export class NatsJetStreamBus implements Bus {
  readonly #nc: NatsConnection;
  readonly #js: JetStreamClient;
  readonly #jsm: JetStreamManager;
  readonly #stream: string;
  readonly #durable: string;

  private constructor(nc: NatsConnection, js: JetStreamClient, jsm: JetStreamManager, stream: string, durable: string) {
    this.#nc = nc;
    this.#js = js;
    this.#jsm = jsm;
    this.#stream = stream;
    this.#durable = durable;
  }

  static async open(options: { readonly servers: string; readonly stream: string; readonly durable: string }): Promise<NatsJetStreamBus> {
    const nc = await connect({ servers: options.servers });
    const jsm = await nc.jetstreamManager();
    try {
      await jsm.streams.info(options.stream);
    } catch {
      await jsm.streams.add({ name: options.stream, subjects: [`${options.stream}.>`] });
    }
    try {
      await jsm.consumers.info(options.stream, options.durable);
    } catch {
      await jsm.consumers.add(options.stream, { durable_name: options.durable, ack_policy: AckPolicy.Explicit, ack_wait: 30_000_000_000 });
    }
    return new NatsJetStreamBus(nc, nc.jetstream(), jsm, options.stream, options.durable);
  }

  async publish(event: FormicaEvent): Promise<void> {
    // 同じイベントを二度入れても一つに数えるよう、イベントの ID を重複を除く印にする。
    await this.#js.publish(`${this.#stream}.${event.source}`, JSON.stringify(event), { msgID: event.id });
  }

  async receive(max: number, waitMs: number): Promise<readonly Delivery[]> {
    const consumer = await this.#js.consumers.get(this.#stream, this.#durable);
    const batch = await consumer.fetch({ max_messages: max, expires: Math.max(1000, waitMs) });
    const out: Delivery[] = [];
    for await (const message of batch) {
      out.push({
        event: JSON.parse(message.string()) as FormicaEvent,
        ack: () => Promise.resolve(message.ack()),
        retry: () => Promise.resolve(message.nak()),
      });
    }
    return out;
  }

  /**
   * stream から範囲のイベントを読み直す。JetStream では読み手ごとに consumer を作れば同じ流れをそれぞれが読めるので、
   * 再生の名前には範囲そのものを入れ、join した側はその範囲を自分で読む。名前に入った範囲と、自分が頼んだ範囲が食い違えば
   * 読まない。alsoTo の受け手も同じ名前で join すれば同じ流れを読めるので、ここで送り分けはしない。
   */
  async *replay(range: { readonly from: string; readonly to: string }, options: ReplayOptions = {}): AsyncIterable<FormicaEvent> {
    const named = `nats-replay-${Buffer.from(JSON.stringify({ from: range.from, to: range.to })).toString("base64url")}`;
    if (options.join !== undefined && options.join !== named) throw new Error(`The replay ${options.join} is not of ${range.from}..${range.to}`);
    if (options.join === undefined) await options.onStart?.(named);
    const name = `replay-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    await this.#jsm.consumers.add(this.#stream, {
      name,
      ack_policy: AckPolicy.None,
      deliver_policy: DeliverPolicy.StartTime,
      opt_start_time: new Date(range.from).toISOString(),
      inactive_threshold: 60_000_000_000,
    });
    // stream は届いた順なので、起きた時刻が範囲の後のイベントの後ろにも、範囲の中のイベントが来うる。途中で止めずに最後まで
    // 読み、範囲の中のものを溜めてから、Bus の決まりどおり起きた順に並べて返す。届いた順のまま返すと、遅れて届いた Issue より
    // 先にそのコメントが流れ、同じ archive でも EventBridge と採点が変わる。
    const collected = new Map<string, FormicaEvent>();
    try {
      const consumer = await this.#js.consumers.get(this.#stream, name);
      for (;;) {
        const batch = await consumer.fetch({ max_messages: 100, expires: 1000 });
        let seen = 0;
        for await (const message of batch) {
          seen++;
          const event = JSON.parse(message.string()) as FormicaEvent;
          if (event.occurredAt >= range.from && event.occurredAt <= range.to && !collected.has(event.id)) collected.set(event.id, event);
        }
        if (seen === 0) break;
      }
    } finally {
      await this.#jsm.consumers.delete(this.#stream, name).catch(() => undefined);
    }
    yield* [...collected.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt) || a.id.localeCompare(b.id));
  }

  async close(): Promise<void> {
    await this.#nc.drain();
  }
}
