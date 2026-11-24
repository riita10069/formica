import { MemoryBus, MemoryObjectStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { AlarmQueuePoller, Connector } from "../src/index.ts";

describe("AlarmQueuePoller", () => {
  it("turns raw alarm state changes into formica events and removes them from the queue", async () => {
    const bus = new MemoryBus();
    const connector = new Connector({ bus, objects: new MemoryObjectStore(), rules: { selfGitHub: [], selfSlack: [], dropTypes: [] } });
    const sent: string[] = [];
    const raw = { "detail-type": "CloudWatch Alarm State Change", id: "a1", time: "2026-11-24T00:00:00Z", detail: { alarmName: "api-5xx", state: { value: "ALARM", reason: "5xx above 1%" } } };
    const sqs = {
      send: (command: { constructor: { name: string } }) => {
        sent.push(command.constructor.name);
        return Promise.resolve(command.constructor.name === "ReceiveMessageCommand" ? { Messages: [{ Body: JSON.stringify(raw), ReceiptHandle: "r" }] } : {});
      },
    } as never;
    const poller = new AlarmQueuePoller({ sqs, queueUrl: "q", connector });
    expect(await poller.poll(0)).toBe(1);
    expect(sent).toEqual(["ReceiveMessageCommand", "DeleteMessageCommand"]);
    const [delivery] = await bus.receive(1, 10);
    expect(delivery!.event).toMatchObject({ source: "cloudwatch", type: "cloudwatch.alarm.alarm", refs: { incident: "alarm:api-5xx" } });
  });
});
