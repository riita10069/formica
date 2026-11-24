import { DeleteMessageCommand, ReceiveMessageCommand, type SQSClient } from "@aws-sdk/client-sqs";

/** SQS の queue を、connector の alarm の受け口にする。受け取り終えた message だけを queue から消す。 */
export class SqsAlarmSource {
  readonly #sqs: { send: SQSClient["send"] };
  readonly #queueUrl: string;

  constructor(options: { readonly sqs: { send: SQSClient["send"] }; readonly queueUrl: string }) {
    this.#sqs = options.sqs;
    this.#queueUrl = options.queueUrl;
  }

  async receive(waitSeconds: number): Promise<{ body: string; done(): Promise<void> }[]> {
    const result = await this.#sqs.send(new ReceiveMessageCommand({ QueueUrl: this.#queueUrl, MaxNumberOfMessages: 10, WaitTimeSeconds: waitSeconds }));
    return (result.Messages ?? []).map((message) => ({
      body: message.Body ?? "{}",
      done: async () => {
        await this.#sqs.send(new DeleteMessageCommand({ QueueUrl: this.#queueUrl, ReceiptHandle: message.ReceiptHandle }));
      },
    }));
  }
}
