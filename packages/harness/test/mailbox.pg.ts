import { randomUUID } from "node:crypto";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { createRegistry, Harness, MemoryStorage } from "@earendil-works/pi-durable";
import { createPool, migrate, PostgresSessionDirectory } from "@formica/storage-postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createRemoteReplyTask, deliverMailbox, MailboxDoc } from "../src/index.ts";

const pool = createPool({ connectionString: inject("pgUrl") });
const schema = "formica_mailbox_test";
beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(() => pool.end());

describe("deliverMailbox", () => {
  it("puts a request into the conversation once even when the pod died between the commit and the ack", async () => {
    const directory = new PostgresSessionDirectory(pool, schema);
    const sessionId = `pm-${randomUUID()}`;
    await directory.create({ sessionId, role: "pm" });
    await directory.send(`candidate-${sessionId}`, sessionId, { kind: "submit", requestId: "candidate:acme/shop#1", content: "a candidate", entry: { kind: "formica.candidate", data: { key: "acme/shop#1" } } });

    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
    const root = await harness.root(context);
    const services = { sessionId, directory };
    const seen: string[] = [];
    const handlers = {
      conversationFor: () => Promise.resolve(root.id as number),
      abort: () => Promise.resolve(),
      report: () => undefined,
      onEntry: (_tx: unknown, _id: number, entry: { kind: string }) => (seen.push(entry.kind), Promise.resolve()),
    };
    // 一回目は commit のあと、ack の前に Pod が落ちたことにする。ack が届かないので、指示は待ちに残る。
    const crashing = { ...services, directory: Object.assign(Object.create(directory) as PostgresSessionDirectory, { ack: () => Promise.reject(new Error("the pod died")) }) };
    await deliverMailbox(harness, crashing, createRemoteReplyTask(services), handlers, context).catch(() => undefined);
    expect((await directory.pending(sessionId, 10)).map((p) => p.id)).toEqual([`candidate-${sessionId}`]);

    // 別の Pod が同じ指示をもう一度受け取っても、処理済みの印があるので会話には入らず、ack だけする。
    await deliverMailbox(harness, services, createRemoteReplyTask(services), handlers, context);
    expect(seen).toEqual(["formica.candidate"]);
    expect(Object.keys((await harness.snapshot(MailboxDoc, context))?.processed ?? {})).toEqual([`candidate-${sessionId}`]);
    expect(await directory.pending(sessionId, 10)).toEqual([]);
    await harness.close(context);
  });

  it("keeps an abort until it is delivered, however often it fails", async () => {
    const directory = new PostgresSessionDirectory(pool, schema);
    const sessionId = `pm-${randomUUID()}`;
    await directory.create({ sessionId, role: "pm" });
    await directory.send(`abort-${sessionId}`, sessionId, { kind: "abort", reason: "stop" });
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
    const root = await harness.root(context);
    const services = { sessionId, directory };
    let failing = true;
    const handlers = {
      conversationFor: () => Promise.resolve(root.id as number),
      abort: () => (failing ? Promise.reject(new Error("the store is down")) : Promise.resolve()),
      report: () => undefined,
    };
    for (let i = 0; i < 10; i++) await deliverMailbox(harness, services, createRemoteReplyTask(services), handlers, context);
    expect((await directory.pending(sessionId, 10)).map((p) => p.id)).toEqual([`abort-${sessionId}`]);
    failing = false;
    expect(await deliverMailbox(harness, services, createRemoteReplyTask(services), handlers, context)).toEqual({ delivered: 1, aborted: true });
    await harness.close(context);
  });

  it("tells the asking task when its request is given up, and never gives up a signal", async () => {
    const directory = new PostgresSessionDirectory(pool, schema);
    const sessionId = `planner-${randomUUID()}`;
    const asker = `pm-${randomUUID()}`;
    await directory.create({ sessionId, role: "planner" });
    await directory.create({ sessionId: asker, role: "pm" });
    await directory.send(`ask-${sessionId}`, sessionId, { kind: "submit", requestId: "ask:1", content: "plan it", replyTo: { sessionId: asker, taskId: 4, key: "plan" } });
    await directory.send(`sig-${sessionId}`, sessionId, { kind: "signal", taskId: 9, signal: "formica.remote-settled", key: "k", value: { status: "done" } });
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry: createRegistry() }, context);
    const services = { sessionId, directory };
    const broken = {
      conversationFor: () => Promise.reject(new Error("the conversation is gone")),
      abort: () => Promise.resolve(),
      report: () => undefined,
    };
    const brokenHarness = Object.assign(Object.create(harness) as Harness, { signal: () => Promise.reject(new Error("the store is down")) });
    for (let i = 0; i < 10; i++) await deliverMailbox(brokenHarness, services, createRemoteReplyTask(services), broken, context);
    // 依頼は諦めて dead letter に移し、依頼した task に答えられなかったと返す。signal は諦めずに残す。
    expect((await directory.pending(sessionId, 10)).map((p) => p.id)).toEqual([`sig-${sessionId}`]);
    const [reply] = await directory.pending(asker, 10);
    expect(reply?.message).toMatchObject({ kind: "signal", taskId: 4, key: "plan", value: { status: "unanswered" } });
    await harness.close(context);
  });
});
