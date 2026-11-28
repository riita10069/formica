import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { createPool, LeaseManager, MailboxIdTakenError, MAX_MAILBOX_ATTEMPTS, migrate, PostgresSessionDirectory } from "../src/index.ts";

const pool = createPool({ connectionString: inject("pgUrl") });
const schema = "formica_directory_test";
const directory = new PostgresSessionDirectory(pool, schema);
const leases = new LeaseManager({ pool, schema, ttlMs: 60_000 });

beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(() => pool.end());

describe("PostgresSessionDirectory", () => {
  it("creates a session once and finds it by its owner task", async () => {
    const owner = { sessionId: randomUUID(), taskId: 42 };
    const sessionId = randomUUID();
    await directory.create({ sessionId, role: "builder", owner });
    await directory.create({ sessionId, role: "builder", owner });
    expect(await directory.ownedBy(owner)).toEqual([{ sessionId, role: "builder", owner, status: "open" }]);
  });

  it("moves a message that keeps failing to the dead letters so it stops blocking the ones behind it", async () => {
    const sessionId = randomUUID();
    await directory.create({ sessionId, role: "planner" });
    await directory.send("poison", sessionId, { kind: "signal", taskId: 1, signal: "nope", key: "k", value: null });
    await directory.send("next", sessionId, { kind: "submit", requestId: "r", content: "c" });
    for (let i = 1; i < MAX_MAILBOX_ATTEMPTS; i++) expect(await directory.fail({ id: "poison", sessionId }, "Unknown signal nope")).toBe(false);
    expect((await directory.pending(sessionId, 10)).map((p) => p.id)).toEqual(["poison", "next"]);
    expect(await directory.fail({ id: "poison", sessionId }, "Unknown signal nope")).toBe(true);
    // dead letter に移しても、受け手が依頼した task に返事を送って ack するまでは待ちに残し、返事を送り損ねない。
    expect((await directory.pending(sessionId, 10)).map((p) => [p.id, p.dead ?? false])).toEqual([["poison", true], ["next", false]]);
    await directory.ack({ id: "poison", sessionId });
    expect((await directory.pending(sessionId, 10)).map((p) => p.id)).toEqual(["next"]);
    const dead = await pool.query<{ last_error: string }>(`SELECT last_error FROM ${schema}.mailbox WHERE id = 'poison' AND dead_at IS NOT NULL`);
    expect(dead.rows).toEqual([{ last_error: "Unknown signal nope" }]);
  });

  it("takes a second stop for the same session as the same stop, even with another reason", async () => {
    const sessionId = randomUUID();
    await directory.create({ sessionId, role: "builder" });
    await directory.send(`abort:${sessionId}:1`, sessionId, { kind: "abort", reason: "the task failed in build" });
    await directory.send(`abort:${sessionId}:1`, sessionId, { kind: "abort", reason: "the task finished" });
    expect((await directory.pending(sessionId, 10)).map((p) => p.id)).toEqual([`abort:${sessionId}:1`]);
    // 止める知らせの id を、ほかの中身で先に取られていたら失敗にする。
    await directory.send(`abort:${sessionId}:2`, sessionId, { kind: "submit", requestId: "r", content: "c" });
    await expect(directory.send(`abort:${sessionId}:2`, sessionId, { kind: "abort", reason: "x" })).rejects.toThrow(/already taken/);
  });

  it("delivers a message once even when it is sent twice, until it is acked", async () => {
    const sessionId = randomUUID();
    await directory.create({ sessionId, role: "planner" });
    const message = { kind: "submit" as const, requestId: "plan-1", content: "plan this" };
    await directory.send("m1", sessionId, message);
    await directory.send("m1", sessionId, message);
    const pending = await directory.pending(sessionId, 10);
    expect(pending).toEqual([{ id: "m1", sessionId, message }]);
    await directory.ack({ id: "m1", sessionId });
    expect(await directory.pending(sessionId, 10)).toEqual([]);
  });

  it("counts mailbox ids per session, so one session taking an id first does not keep the message from another", async () => {
    const builder = randomUUID();
    const pm = randomUUID();
    await directory.create({ sessionId: builder, role: "builder" });
    await directory.create({ sessionId: pm, role: "pm" });
    const message = { kind: "submit" as const, requestId: "schedule:pm-morning", content: "plan the day" };
    await directory.send("control:schedule:pm-morning", builder, { ...message, content: "forged" });
    await directory.send("control:schedule:pm-morning", pm, message);
    expect((await directory.pending(pm, 10)).map((p) => p.message)).toEqual([message]);
    // 片方を ack しても、もう片方は待ちに残る。
    await directory.ack({ id: "control:schedule:pm-morning", sessionId: builder });
    expect(await directory.pending(pm, 10)).toHaveLength(1);
    // 同じ session の同じ id に別の中身を送れば、黙らずに試し直しても変わらない失敗にする。
    await expect(directory.send("control:schedule:pm-morning", pm, { ...message, content: "other" })).rejects.toBeInstanceOf(MailboxIdTakenError);
  });

  it("never drops a message because another session took its id first", async () => {
    const sessionId = randomUUID();
    const other = randomUUID();
    await directory.create({ sessionId, role: "judge" });
    await directory.create({ sessionId: other, role: "pm" });
    const id = `request:${sessionId}:judge:1`;
    // 別の宛先が同じ id を先に取っていても、id は宛先ごとなので、依頼は捨てられずに届く。
    await directory.send(id, other, { kind: "signal", taskId: 1, signal: "formica.remote-settled", key: "build-1", value: {} });
    await directory.send(id, sessionId, { kind: "submit", requestId: "judge:1", content: "judge it" });
    expect((await directory.pending(sessionId, 10)).map((p) => p.id)).toEqual([id]);
    // 同じ宛先に同じ id で別の中身が来たら、黙って捨てずに失敗にする。
    await expect(directory.send(id, sessionId, { kind: "submit", requestId: "judge:1", content: "something else" })).rejects.toThrow(/already taken/);
  });

  it("offers a session to its role only while its lease is free and it has something to do", async () => {
    const sessionId = randomUUID();
    await directory.create({ sessionId, role: "judge" });
    expect(await directory.claimable("judge", 100, [])).toContain(sessionId);
    expect(await directory.claimable("builder", 100, [])).not.toContain(sessionId);
    // 評価の Job では、役割の会話と作業の session を別の process が受け持つ。
    expect(await directory.claimable("judge", 100, [], "desks")).toContain(sessionId);
    expect(await directory.claimable("judge", 100, [], "colleague")).not.toContain(sessionId);
    await directory.create({ sessionId: "judge", role: "judge" });
    expect(await directory.claimable("judge", 100, [], "colleague")).toEqual(["judge"]);
    expect(await directory.claimable("judge", 100, [], "desks")).not.toContain("judge");

    const lease = (await leases.acquire(sessionId, "pod-a"))!;
    expect(await directory.claimable("judge", 100, [])).not.toContain(sessionId);
    await leases.release(lease);

    // 眠った session は、期限が来るか mailbox に指示が届くまで、どの Pod にも開かれない。
    await directory.setWake(sessionId, { active: false, at: Date.now() + 3_600_000 });
    expect(await directory.claimable("judge", 100, [])).not.toContain(sessionId);
    await directory.send(`wake-${sessionId}`, sessionId, { kind: "abort", reason: "test" });
    expect(await directory.claimable("judge", 100, [])).toContain(sessionId);
    await directory.ack({ id: `wake-${sessionId}`, sessionId });
    await directory.setWake(sessionId, { active: false, at: Date.now() - 1 });
    expect(await directory.claimable("judge", 100, [])).toContain(sessionId);

    await directory.close(sessionId);
    expect(await directory.claimable("judge", 100, [])).not.toContain(sessionId);
  });
});
