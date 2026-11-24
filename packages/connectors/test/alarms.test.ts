import { MemoryBus, MemoryObjectStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { AlarmQueuePoller, Connector, type AlarmMessage } from "../src/index.ts";

describe("AlarmQueuePoller", () => {
  it("turns raw alarm state changes into formica events and lets the source forget only what it took in", async () => {
    const bus = new MemoryBus();
    const connector = new Connector({ bus, objects: new MemoryObjectStore(), rules: { selfGitHub: [], selfSlack: [], dropTypes: [] } });
    const raw = { "detail-type": "CloudWatch Alarm State Change", id: "a1", time: "2026-11-24T00:00:00Z", detail: { alarmName: "api-5xx", state: { value: "ALARM", reason: "5xx above 1%" } } };
    const done: string[] = [];
    const message = (id: string): AlarmMessage => ({ body: JSON.stringify({ ...raw, id }), done: () => (done.push(id), Promise.resolve()) });
    const poller = new AlarmQueuePoller({ source: { receive: () => Promise.resolve([message("a1")]) }, connector });
    expect(await poller.poll(0)).toBe(1);
    expect(done).toEqual(["a1"]);
    const [delivery] = await bus.receive(1, 10);
    expect(delivery!.event).toMatchObject({ source: "cloudwatch", type: "cloudwatch.alarm.alarm", refs: { incident: "alarm:api-5xx" } });
    // 取り込めなかったものは受け口に残し、もう一度届くのを待つ。
    const failing = new AlarmQueuePoller({
      source: { receive: () => Promise.resolve([message("a2")]) },
      connector: { ingest: () => Promise.reject(new Error("the bus is down")) } as unknown as Connector,
    });
    await expect(failing.poll(0)).rejects.toThrow(/bus is down/);
    expect(done).toEqual(["a1"]);
  });
});
