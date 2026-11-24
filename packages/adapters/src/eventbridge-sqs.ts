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
import type { Bus, Delivery, FormicaEvent, ReplayOptions } from "@formica/core";

/** SDK の client のうち、send だけを使う。テストでは偽物を渡し、AWS を呼ばずに確かめる。 */
type Sender<C> = { send: C extends { send: infer S } ? S : never };

export interface EventBridgeSqsOptions {
  readonly eventBridge: Sender<EventBridgeClient>;
  readonly sqs: Sender<SQSClient>;
  readonly eventBusName: string;
  /** formica バスのルールが送る inbox の queue。 */
  readonly queueUrl: string;
  /**
   * 再生のときに使う。archive、archive を作った formica のバス、再生だけを拾うルール、そのルールが送る queue。
   * EventBridge は archive を作ったバスにしか再生できないので、再生も formica のバスに流し、そのルールにだけ当てる。
   */
  readonly replay?: { readonly archiveArn: string; readonly busArn: string; readonly ruleArn: string; readonly queueUrl: string };
  /** 再生が COMPLETED になったあと、queue がこの回数続けて空なら、届くものは届いたとみなす。 */
  readonly replayQuietPolls?: number;
  readonly source?: string;
}

const envelopeOf = (body: string | undefined): { event: FormicaEvent; replayName?: string } => {
  const envelope = JSON.parse(body ?? "{}") as { detail?: FormicaEvent; "replay-name"?: string };
  if (envelope.detail === undefined) throw new Error("SQS message is not an EventBridge envelope");
  return { event: envelope.detail, ...(envelope["replay-name"] === undefined ? {} : { replayName: envelope["replay-name"] }) };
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

  async #drain(queueUrl: string, max: number, waitMs: number): Promise<(Delivery & { replayName?: string; release(): Promise<void> })[]> {
    const { sqs } = this.#options;
    const result = await sqs.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: Math.min(10, Math.max(1, max)),
        WaitTimeSeconds: Math.min(20, Math.floor(waitMs / 1000)),
        MessageSystemAttributeNames: ["ApproximateReceiveCount"],
      }),
    );
    return (result.Messages ?? []).map((message) => ({
      ...envelopeOf(message.Body),
      ack: async () => {
        await sqs.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle }));
      },
      // すぐ見えるように返すと、データベースが落ちている数十秒の間に受け取りの回数を使い切り、dead letter に移る。受け取った
      // 回数に合わせて、次に見えるまでの間を倍にしていく。
      retry: async () => {
        const received = Number(message.Attributes?.ApproximateReceiveCount ?? "1");
        const delay = Math.min(900, 30 * 2 ** Math.max(0, received - 1));
        await sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle, VisibilityTimeout: delay }));
      },
      // 自分のものではないメッセージを、待たせずにすぐ見えるように返す。失敗ではないので間を延ばさない。
      release: async () => {
        await sqs.send(new ChangeMessageVisibilityCommand({ QueueUrl: queueUrl, ReceiptHandle: message.ReceiptHandle, VisibilityTimeout: 0 }));
      },
    }));
  }

  /**
   * archive を formica のバスに再生し、再生だけを拾うルールの queue から読み出す。新旧の再生が同時に走っても混ざらないよう、
   * 自分の再生の名前のものだけを取り、ほかの再生のものはすぐ見えるように返す。COMPLETED のあとも、queue がしばらく空になるまで読む。
   */
  async *replay(range: { readonly from: string; readonly to: string }, options: ReplayOptions = {}): AsyncIterable<FormicaEvent> {
    const replay = this.#options.replay;
    if (replay === undefined) throw new Error("replay is not configured");
    const name = options.join ?? `formica-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    if (options.join === undefined) {
      // 一つの再生を、自分の rule と、同じ流れを受け取るほかの rule に同時に当てる。
      await this.#options.eventBridge.send(
        new StartReplayCommand({
          ReplayName: name,
          EventSourceArn: replay.archiveArn,
          EventStartTime: new Date(range.from),
          EventEndTime: new Date(range.to),
          Destination: { Arn: replay.busArn, FilterArns: [replay.ruleArn, ...(options.alsoTo ?? [])] },
        }),
      );
      await options.onStart?.(name);
    }
    const collected = new Map<string, FormicaEvent>();
    let state = "STARTING";
    let quiet = 0;
    while (state !== "COMPLETED" || quiet < (this.#options.replayQuietPolls ?? 5)) {
      let mine = 0;
      for (const delivery of await this.#drain(replay.queueUrl, 10, 1000)) {
        if (delivery.replayName !== name) {
          // ほかの再生のイベントは、すぐ相手が読めるように返す。待たせると、相手は読み終えたと思って取りこぼす。
          await delivery.release();
          continue;
        }
        collected.set(delivery.event.id, delivery.event);
        await delivery.ack();
        mine++;
      }
      quiet = mine === 0 ? quiet + 1 : 0;
      if (state !== "COMPLETED") {
        const described = await this.#options.eventBridge.send(new DescribeReplayCommand({ ReplayName: name }));
        state = described.State ?? "FAILED";
        if (state === "FAILED" || state === "CANCELLED") throw new Error(`replay ${name} ${state}`);
        if (state === "COMPLETED") quiet = 0;
      }
    }
    // 再生は送った順を保証しないので、起きた順に並べ直してから流す。
    yield* [...collected.values()].sort((a, b) => a.occurredAt.localeCompare(b.occurredAt));
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}
