import { spawn, type ChildProcess } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FormicaEvent } from "@formica/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AgentCoreWebSearch, DirectoryObjectStore, EventBridgeSqsBus, HttpFetcher, NatsJetStreamBus, S3ObjectStore, SqsAlarmSource } from "../src/index.ts";

const event = (id: string, occurredAt: string): FormicaEvent => ({
  id,
  source: "github",
  type: "github.issues.opened",
  occurredAt,
  actor: { kind: "person", github: "alice" },
  refs: { repo: "acme/shop", issue: 1 },
});

/** SDK の client の代わり。送られた command を記録し、決めた答えを返す。 */
function fakeClient(answer: (name: string, input: Record<string, unknown>) => unknown) {
  const sent: { name: string; input: Record<string, unknown> }[] = [];
  return {
    sent,
    send: ((command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      sent.push({ name: command.constructor.name, input: command.input });
      return Promise.resolve(answer(command.constructor.name, command.input));
    }) as never,
  };
}

describe("EventBridgeSqsBus", () => {
  it("publishes to the formica bus, reads the inbox queue, and acks or retries each message", async () => {
    const eventBridge = fakeClient(() => ({ FailedEntryCount: 0 }));
    const queued = [{ Body: JSON.stringify({ detail: event("e1", "2026-11-24T00:00:00Z") }), ReceiptHandle: "r1", Attributes: { ApproximateReceiveCount: "3" } }];
    const sqs = fakeClient((name) => (name === "ReceiveMessageCommand" ? { Messages: queued.splice(0) } : {}));
    const bus = new EventBridgeSqsBus({ eventBridge, sqs, eventBusName: "formica", queueUrl: "https://sqs/inbox" });
    await bus.publish(event("e1", "2026-11-24T00:00:00Z"));
    expect(eventBridge.sent[0]!.input).toMatchObject({ Entries: [{ EventBusName: "formica", DetailType: "github.issues.opened" }] });
    const [delivery] = await bus.receive(5, 20_000);
    expect(delivery!.event.id).toBe("e1");
    await delivery!.retry();
    await delivery!.ack();
    expect(sqs.sent.map((s) => s.name)).toEqual(["ReceiveMessageCommand", "ChangeMessageVisibilityCommand", "DeleteMessageCommand"]);
    expect(sqs.sent[0]!.input).toMatchObject({ WaitTimeSeconds: 20, MaxNumberOfMessages: 5 });
    // 三度目の受け取りで失敗したものは、すぐには返さず二分待たせる。
    expect(sqs.sent[1]!.input).toMatchObject({ VisibilityTimeout: 120 });
  });

  it("joins a replay another process started, without starting one, and can hand one replay to several rules", async () => {
    let state = 0;
    const eventBridge = fakeClient((name) => (name === "DescribeReplayCommand" ? { State: ++state > 1 ? "COMPLETED" : "RUNNING" } : {}));
    const sqs = fakeClient((name) => (name === "ReceiveMessageCommand" ? { Messages: [] } : {}));
    const bus = new EventBridgeSqsBus({ eventBridge, sqs, eventBusName: "formica", queueUrl: "q", replay: { archiveArn: "arn:archive", busArn: "arn:bus", ruleArn: "arn:mine", queueUrl: "rq" }, replayQuietPolls: 1 });
    for await (const _ of bus.replay({ from: "a", to: "b" }, { join: "formica-started-elsewhere" })) void _;
    expect(eventBridge.sent.map((s) => s.name)).not.toContain("StartReplayCommand");
    const started: string[] = [];
    state = 0;
    for await (const _ of bus.replay({ from: "a", to: "b" }, { alsoTo: ["arn:other"], onStart: (name) => (started.push(name), Promise.resolve()) })) void _;
    expect(eventBridge.sent.find((s) => s.name === "StartReplayCommand")?.input).toMatchObject({ Destination: { FilterArns: ["arn:mine", "arn:other"] } });
    expect(started).toHaveLength(1);
  });

  it("replays the archive in the order things happened", async () => {
    let state = 0;
    let mine = "";
    const eventBridge = fakeClient((name, input) => {
      if (name === "StartReplayCommand") mine = String(input.ReplayName);
      return name === "DescribeReplayCommand" ? { State: ++state > 1 ? "COMPLETED" : "RUNNING" } : {};
    });
    const batches = () => [
      [
        { Body: JSON.stringify({ detail: event("late", "2026-11-24T02:00:00Z"), "replay-name": mine }), ReceiptHandle: "a" },
        { Body: JSON.stringify({ detail: event("other", "2026-11-24T01:30:00Z"), "replay-name": "formica-someone-else" }), ReceiptHandle: "c" },
      ],
      [],
      // COMPLETED のあとに遅れて届いたもの。
      [{ Body: JSON.stringify({ detail: event("early", "2026-11-24T01:00:00Z"), "replay-name": mine }), ReceiptHandle: "b" }],
    ];
    let round = -1;
    let pending: ReturnType<typeof batches> = [];
    const sqs = fakeClient((name) => {
      if (name !== "ReceiveMessageCommand") return {};
      if (round === -1) pending = batches();
      round++;
      return { Messages: pending[round] ?? [] };
    });
    const bus = new EventBridgeSqsBus({
      eventBridge,
      sqs,
      eventBusName: "formica",
      queueUrl: "q",
      replay: { archiveArn: "arn:archive", busArn: "arn:formica-bus", ruleArn: "arn:replay-rule", queueUrl: "replay-q" },
      replayQuietPolls: 2,
    });
    const ids: string[] = [];
    for await (const e of bus.replay({ from: "2026-11-24T00:00:00Z", to: "2026-11-25T00:00:00Z" })) ids.push(e.id);
    expect(ids).toEqual(["early", "late"]);
    expect(eventBridge.sent[0]).toMatchObject({ name: "StartReplayCommand", input: { EventSourceArn: "arn:archive", Destination: { Arn: "arn:formica-bus", FilterArns: ["arn:replay-rule"] } } });
    // ほかの再生のものは消さずに、すぐ見えるように返す。
    expect(eventBridge.sent.filter((s) => s.name === "StartReplayCommand")).toHaveLength(1);
    expect(sqs.sent.filter((s) => s.name === "ChangeMessageVisibilityCommand").map((s) => s.input)).toEqual([expect.objectContaining({ ReceiptHandle: "c", VisibilityTimeout: 0 })]);
  });
});

describe("S3ObjectStore", () => {
  it("writes holdout objects only when absent, with a conditional put", async () => {
    let exists = false;
    const s3 = fakeClient((name, input) => {
      if (name !== "PutObjectCommand") return {};
      if (input.IfNoneMatch === "*" && exists) throw Object.assign(new Error("PreconditionFailed"), { $metadata: { httpStatusCode: 412 } });
      exists = true;
      return {};
    });
    const store = new S3ObjectStore({ s3, bucket: "holdout", prefix: "acme/" });
    expect(await store.putIfAbsent("a.feature", "x")).toBe(true);
    expect(await store.putIfAbsent("a.feature", "y")).toBe(false);
    expect(s3.sent[0]!.input).toMatchObject({ Bucket: "holdout", Key: "acme/a.feature", IfNoneMatch: "*" });
  });

  it("follows list pages and treats a missing key as absent", async () => {
    const s3 = fakeClient((name, input) => {
      if (name === "GetObjectCommand") throw Object.assign(new Error("missing"), { name: "NoSuchKey" });
      return input.ContinuationToken === undefined
        ? { Contents: [{ Key: "p/b" }], IsTruncated: true, NextContinuationToken: "t" }
        : { Contents: [{ Key: "p/a" }], IsTruncated: false };
    });
    const store = new S3ObjectStore({ s3, bucket: "b", prefix: "p/" });
    expect(await store.list("")).toEqual(["a", "b"]);
    expect(await store.get("nope")).toBeUndefined();
  });
});

describe("S3ObjectStore without an unconditioned ListBucket", () => {
  it("reads a denied get as absent only when listing shows the key is not there", async () => {
    const present = new Set(["p/runs/1/report.json"]);
    const s3 = fakeClient((name, input) => {
      if (name === "GetObjectCommand") throw Object.assign(new Error("denied"), { name: "AccessDenied" });
      if (String(input.Prefix).startsWith("p/secret")) throw Object.assign(new Error("denied"), { name: "AccessDenied" });
      return { Contents: [...present].filter((k) => k.startsWith(String(input.Prefix))).map((Key) => ({ Key })), IsTruncated: false };
    });
    const store = new S3ObjectStore({ s3, bucket: "b", prefix: "p/" });
    expect(await store.get("runs/2/report.json")).toBeUndefined();
    // 在るのに読めないキーと、一覧も拒まれるキーは、無いことにせず誤りにする。
    await expect(store.get("runs/1/report.json")).rejects.toThrow(/denied/);
    await expect(store.get("secret/x")).rejects.toThrow(/denied/);
  });
});

describe("DirectoryObjectStore", () => {
  it("never lets a key leave its directory", async () => {
    const store = new DirectoryObjectStore(mkdtempSync(join(tmpdir(), "objects-")));
    expect(await store.putIfAbsent("x/y.txt", "1")).toBe(true);
    expect(await store.putIfAbsent("x/y.txt", "2")).toBe(false);
    expect(await store.list("x/")).toEqual(["x/y.txt"]);
    await expect(store.put("../escape", "z")).rejects.toThrow(/relative segment/);
    // 中で畳まれる .. も通さない。ある置き場の key で、別の置き場を書き換えさせない。
    await expect(store.put("bundles/x/../../events/e1", "z")).rejects.toThrow(/relative segment/);
  });
});

describe("NatsJetStreamBus", () => {
  let server: ChildProcess;
  let url = "";
  beforeAll(async () => {
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port } = probe.address() as { port: number };
        probe.close(() => resolve(port));
      });
    });
    // loopback にだけ bind して、テストの間も外から届く口を作らない。
    server = spawn("nats-server", ["-js", "-a", "127.0.0.1", "-p", String(port), "-sd", mkdtempSync(join(tmpdir(), "nats-"))], { stdio: "ignore" });
    url = `nats://127.0.0.1:${port}`;
    for (let i = 0; i < 50; i++) {
      try {
        await (await NatsJetStreamBus.open({ servers: url, stream: "probe", durable: "probe" })).close();
        return;
      } catch {
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  });
  afterAll(() => {
    server.kill();
  });

  it("delivers until acked, drops duplicate publishes, and replays from a start time", async () => {
    const bus = await NatsJetStreamBus.open({ servers: url, stream: "formica", durable: "inbox" });
    try {
      await bus.publish(event("n1", "2026-11-24T00:00:00Z"));
      await bus.publish(event("n1", "2026-11-24T00:00:00Z"));
      await bus.publish(event("n2", "2026-11-24T01:00:00Z"));
      const first = await bus.receive(10, 1000);
      expect(first.map((d) => d.event.id)).toEqual(["n1", "n2"]);
      await first[0]!.ack();
      await first[1]!.retry();
      const again = await bus.receive(10, 1000);
      expect(again.map((d) => d.event.id)).toEqual(["n2"]);
      await again[0]!.ack();
      // 遅れて届いた、範囲の中のイベントも読む。範囲の後のイベントの後ろにあっても、そこで止めない。
      await bus.publish(event("n0", "2026-11-23T23:00:00Z"));
      const range = { from: "2000-01-01T00:00:00Z", to: "2026-11-24T00:30:00Z" };
      let started = "";
      const replayed: string[] = [];
      for await (const e of bus.replay(range, { onStart: (name) => ((started = name), Promise.resolve()) })) replayed.push(e.id);
      expect(replayed).toEqual(["n1", "n0"]);
      // 始めた側が知らせた名前で join すると、同じ範囲を読む。範囲の違う名前では読まない。
      const joined: string[] = [];
      for await (const e of bus.replay(range, { join: started })) joined.push(e.id);
      expect(joined).toEqual(replayed);
      await expect(async () => {
        for await (const _ of bus.replay({ ...range, to: "2026-11-25T00:00:00Z" }, { join: started })) void _;
      }).rejects.toThrow(/not of/);
    } finally {
      await bus.close();
    }
    // 再生は空の batch が来るまで読むので、一回ごとに待つ時間がかかる。
  }, 30_000);
});

describe("SqsAlarmSource", () => {
  it("hands over the queue's messages and deletes one only when it is done", async () => {
    const sent: string[] = [];
    const sqs = {
      send: (command: { constructor: { name: string }; input: { ReceiptHandle?: string } }) => {
        sent.push(`${command.constructor.name}${command.input.ReceiptHandle === undefined ? "" : `:${command.input.ReceiptHandle}`}`);
        return Promise.resolve(command.constructor.name === "ReceiveMessageCommand" ? { Messages: [{ Body: "{}", ReceiptHandle: "r1" }, { Body: "{}", ReceiptHandle: "r2" }] } : {});
      },
    } as never;
    const [first] = await new SqsAlarmSource({ sqs, queueUrl: "q" }).receive(0);
    await first!.done();
    expect(sent).toEqual(["ReceiveMessageCommand", "DeleteMessageCommand:r1"]);
  });
});

describe("AgentCore web search and the HTTP fetcher", () => {
  it("searches through InvokeWebSearch with the built-in search, at most 25 results, within the given sites", async () => {
    const client = fakeClient(() => ({ results: [{ title: "fs", url: "https://nodejs.org/api/fs.html", text: "File system", publishedAt: new Date("2026-01-02T00:00:00Z") }] }));
    const search = new AgentCoreWebSearch({ region: "ap-northeast-1", client: client as never });
    const results = await search.search("readFile", { maxResults: 100, domains: ["nodejs.org"] });
    expect(client.sent[0]).toEqual({ name: "InvokeWebSearchCommand", input: { webSearchId: "web-search.v1", searchQuery: "readFile", maxResults: 25, filters: { domainFilter: { include: ["nodejs.org"] } } } });
    expect(results).toEqual([{ title: "fs", url: "https://nodejs.org/api/fs.html", text: "File system", publishedAt: "2026-01-02T00:00:00.000Z" }]);
  });

  it("follows redirects only to allowed sites and returns the text of HTML pages", async () => {
    const responses: Record<string, Response> = {
      "https://nodejs.org/old": new Response(null, { status: 301, headers: { location: "/api/fs.html" } }),
      "https://nodejs.org/api/fs.html": new Response("<title>fs</title><p>Read files.</p>", { headers: { "content-type": "text/html" } }),
      "https://nodejs.org/out": new Response(null, { status: 302, headers: { location: "https://evil.example/" } }),
    };
    const fetcher = new HttpFetcher({
      check: (url) => (new URL(url).hostname === "nodejs.org" ? undefined : `${url} is not allowed`),
      fetch: ((url: string) => Promise.resolve(responses[url]!)) as never,
    });
    expect(await fetcher.fetch("https://nodejs.org/old")).toEqual({ url: "https://nodejs.org/api/fs.html", title: "fs", text: "Read files." });
    await expect(fetcher.fetch("https://nodejs.org/out")).rejects.toThrow(/not allowed/);
  });
});
