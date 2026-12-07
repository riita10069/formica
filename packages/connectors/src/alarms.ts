import { cloudWatchBody, findingBody, normalizeCloudWatch, normalizeFinding } from "./cloudwatch.ts";
import type { Connector } from "./connector.ts";

/** alarm の状態変化を一通ずつ渡す受け口。done を呼ぶまで、受け口は同じものをもう一度渡してよい。 */
export interface AlarmMessage {
  readonly body: string;
  done(): Promise<void>;
}

/**
 * alarm の状態変化の受け口。本番は SQS の queue で、@formica/adapters の SqsAlarmSource が受け持つ。connector は SQS を
 * 知らないので、ほかの queue に差し替えても変わらない。
 */
export interface AlarmSource {
  receive(waitSeconds: number): Promise<readonly AlarmMessage[]>;
}

/**
 * CloudWatch の alarm の受け口を読む。CloudWatch は本物を使い、alarm の状態変化は既定のバスから受け口に届く。
 * connector が形をそろえてから formica のバスに入れるので、alarm もほかのイベントと同じく archive に残る。
 */
export class AlarmQueuePoller {
  readonly #source: AlarmSource;
  readonly #connector: Connector;

  constructor(options: { readonly source: AlarmSource; readonly connector: Connector }) {
    this.#source = options.source;
    this.#connector = options.connector;
  }

  /** 一度だけ受けて取り込む。取り込めたものだけを受け口から消し、失敗したものはもう一度届くのを待つ。 */
  async poll(waitSeconds = 20): Promise<number> {
    let ingested = 0;
    for (const message of await this.#source.receive(waitSeconds)) {
      const raw = JSON.parse(message.body) as Record<string, unknown>;
      // alarm の受け口には、同じ既定のバスのルールで GuardDuty と Security Hub の finding も流れてくる。
      const alarm = normalizeCloudWatch(raw);
      const finding = alarm === undefined ? normalizeFinding(raw) : undefined;
      const event = alarm ?? finding;
      if (event !== undefined) {
        await this.#connector.ingest(event, alarm !== undefined ? cloudWatchBody(raw) : findingBody(raw));
        ingested++;
      }
      await message.done();
    }
    return ingested;
  }
}
