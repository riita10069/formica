import {
  DescribeReplayCommand,
  PutEventsCommand,
  StartReplayCommand,
  type EventBridgeClient,
} from "@aws-sdk/client-eventbridge";
import {
  ChangeMessageVisibilityCommand,
  DeleteMessageCommand,
  ReceiveMessageCommand,
  type SQSClient,
} from "@aws-sdk/client-sqs";
import type { Bus, Delivery, FormicaEvent } from "@formica/core";

/** SDK の client のうち、send だけを使う。テストでは偽物を渡し、AWS を呼ばずに確かめる。 */
type Sender<C> = { send: C extends { send: infer S } ? S : never };

export interface EventBridgeSqsOptions {
  readonly eventBridge: Sender<EventBridgeClient>;
  readonly sqs: Sender<SQSClient>;
  readonly eventBusName: string;
  /** formica バスのルールが送る inbox の queue。 */
  readonly queueUrl: string;
  /** 再生のときに使う。archive、再生の行き先のバス、そのバスのルールが送る queue。 */
  readonly replay?: { readonly archiveArn: string; readonly busArn: string; readonly queueUrl: string };
  readonly source?: string;
}

const envelopeEvent = (body: string | undefined): FormicaEvent => {
  const envelope = JSON.parse(body ?? "{}") as { detail?: FormicaEvent };
  if (envelope.detail === undefined) throw new Error("SQS message is not an EventBridge envelope");
  return envelope.detail;
};

/**
 * EventBridge と SQS で formica の bus を実装する。connector は PutEvents でバスに入れ、ルールが SQS の inbox に送る。
 * archive に全部のイベントが残るので、replay で過去の流れを新旧の formica に流し直せる。
 */
export class EventBridgeSqsBus implements Bus {
  readonly #options: EventBridgeSqsOptions;

  constructor(options: EventBridgeSqsOptions) {
    this.#options = options;
  }

  async publish(event: FormicaEvent): Promise<void> {
    const result = await this.#options.eventBridge.send(
      new PutEventsCommand({
        Entries: [
          {
            EventBusName: this.#options.eventBusName,
            Source: this.#options.source ?? "formica.connector",
            DetailType: event.type,
            Detail: JSON.stringify(event),
            Time: new Date(event.occurredAt),
          },
        ],
      }),
    );
    if ((result.FailedEntryCount ?? 0) > 0) throw new Error(`PutEvents failed: ${result.Entries?.[0]?.ErrorMessage ?? "unknown"}`);
  }

  async receive(max: number, waitMs: number): Promise<readonly Delivery[]> {
    return this.#drain(this.#options.queueUrl, max, waitMs);
  }

  async #drain(queueUrl: string, max: number, waitMs: number): Promise<Delivery[]> {
    const { sqs } = this.#options;
    const result = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: Math.min(10, Math.max(1, max)),
        WaitTimeSeconds: Math.min(20, Math.floor(waitMs / 1000)),
      }),
    );
    return (result.Messages ?? []).map((message) => ({
      event: envelopeEvent(message.Body),
      ack: async () => {
        await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }));
      },
      retry: async () => {
        await sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle, VisibilityTimeout: 0 }));
      },
    }));
  }

  /** archive から再生のバスに流し、そのバスの queue から読み出す。再生が終わり queue が空になるまで続ける。 */
  async *replay(range: { readonly from: string; readonly to: string }): AsyncIterable<FormicaEvent> {
    const replay = this.#options.replay;
    if (replay === undefined) throw new Error("replay is not configured");
    const name = `formica-${Date.now()}`;
    await this.#options.eventBridge.send(
      new StartReplayCommand({
        ReplayName: name,
        EventSourceArn: replay.archiveArn,
        EventStartTime: new Date(range.from),
        EventEndTime: new Date(range.to),
        Destination: { Arn: replay.busArn },
      }),
    );
    const collected: FormicaEvent[] = [];
    let state = "STARTING";
    while (true) {
      for (const delivery of await this.#drain(replay.queueUrl, 10, 1000)) {
        collected.push(delivery.event);
        await delivery.ack();
      }
      if (state === "COMPLETED") break;
      const described = await this.#options.eventBridge.send(new DescribeReplayCommand({ ReplayName: name }));
      state = described.State ?? "FAILED";
      if (state === "FAILED" || state === "CANCELLED") throw new Error(`replay ${name} ${state}`);
    }
    // 再生は送った順を保証しないので、起きた順に並べ直してから流す。
    yield* collected.sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
