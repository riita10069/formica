import type { Bus, Delivery, FormicaEvent } from "@formica/core";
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

  async *replay(range: { readonly from: string; readonly to: string }): AsyncIterable<FormicaEvent> {
    const name = `replay-${Date.now()}`;
    await this.#jsm.consumers.add(this.#stream, {
      name,
      ack_policy: AckPolicy.None,
      deliver_policy: DeliverPolicy.StartTime,
      opt_start_time: new Date(range.from).toISOString(),
      inactive_threshold: 60_000_000_000,
    });
    try {
      const consumer = await this.#js.consumers.get(this.#stream, name);
      while (true) {
        const batch = await consumer.fetch({ max_messages: 100, expires: 1000 });
        let seen = 0;
        for await (const message of batch) {
          seen++;
          const event = JSON.parse(message.string()) as FormicaEvent;
          if (event.occurredAt > range.to) return;
          if (event.occurredAt >= range.from) yield event;
        }
        if (seen === 0) return;
      }
    } finally {
      await this.#jsm.consumers.delete(this.#stream, name).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    await this.#nc.drain();
  }
}
