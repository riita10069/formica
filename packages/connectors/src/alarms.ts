import { DeleteMessageCommand, ReceiveMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";
import { cloudWatchBody, normalizeCloudWatch } from "./cloudwatch.ts";
import type { Connector } from "./connector.ts";

/**
 * CloudWatch の alarm の queue を読む。CloudWatch は本物を使い、alarm の状態変化は既定のバスから この queue に届く。
 * connector が形をそろえてから formica のバスに入れるので、alarm もほかのイベントと同じく archive に残る。
 */
export class AlarmQueuePoller {
  readonly #sqs: { send: SQSClient["send"] };
  readonly #queueUrl: string;
  readonly #connector: Connector;

  constructor(options: { readonly sqs: { send: SQSClient["send"] }; readonly queueUrl: string; readonly connector: Connector }) {
    this.#sqs = options.sqs;
    this.#queueUrl = options.queueUrl;
    this.#connector = options.connector;
  }

  /** 一度だけ受けて取り込む。取り込めたものだけを queue から消し、失敗したものはもう一度届くのを待つ。 */
  async poll(waitSeconds = 20): Promise<number> {
    const result = await this.#sqs.send(new ReceiveMessageCommand({ QueueUrl: this.#queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: waitSeconds }));
    let ingested = 0;
    for (const message of result.Messages ?? []) {
      const raw = JSON.parse(message.Body ?? "{}") as Record<string, unknown>;
      const event = normalizeCloudWatch(raw);
      if (event !== undefined) {
        await this.#connector.ingest(event, cloudWatchBody(raw));
        ingested++;
      }
      await this.#sqs.send(new DeleteMessageCommand({ QueueUrl: this.#queueUrl, ReceiptHandle: message.ReceiptHandle }));
    }
    return ingested;
  }
}
