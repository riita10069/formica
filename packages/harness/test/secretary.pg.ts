import { randomUUID } from "node:crypto";
import { createPool, migrate } from "@formica/storage-postgres";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { chatSince, CONFIRMATION, PostgresPendingRequests } from "../src/secretary-store.ts";

const pool = createPool({ connectionString: inject("pgUrl") });
const schema = "formica_secretary_test";
beforeAll(async () => {
  const client = await pool.connect();
  try {
    await migrate(client, schema);
  } finally {
    client.release();
  }
});
afterAll(() => pool.end());

describe("the secretary's pending requests", () => {
  it("sends a request once for its code within the hour, and no more than the cap a day", async () => {
    const pending = new PostgresPendingRequests(pool, schema);
    const session = `secretary:${randomUUID().slice(0, 8)}`;
    const first = await pending.add(session, "acme/shop", "Add a dark mode.");
    expect(CONFIRMATION.test(`yes ${first}`)).toBe(true);
    expect(await pending.claim(session, "zzzzzz", "e0", 2)).toBe("unknown");
    // ほかの人の session の code では送れない。
    expect(await pending.claim("secretary:someone-else", first, "e0", 2)).toBe("unknown");
    expect(await pending.claim(session, first.toUpperCase(), "e1", 2)).toEqual({ repo: "acme/shop", request: "Add a dark mode." });
    expect(await pending.claim(session, first, "e1b", 2)).toBe("unknown");

    // 送り切れなかった頼みは戻せ、もう一度送れる。
    await pending.release(session, first, "e1");
    expect(await pending.claim(session, first, "e1c", 2)).toEqual({ repo: "acme/shop", request: "Add a dark mode." });

    const second = await pending.add(session, "acme/shop", "Second.");
    const third = await pending.add(session, "acme/shop", "Third.");
    expect(await pending.claim(session, second, "e2", 2)).toEqual({ repo: "acme/shop", request: "Second." });
    expect(await pending.claim(session, third, "e3", 2)).toBe("capped");
    // 一日より前に送った頼みは数えない。
    await pool.query(`UPDATE ${schema}.secretary_pending SET sent_at = now() - interval '25 hours' WHERE session_id = $1 AND sent IS NOT NULL`, [session]);
    expect(await pending.claim(session, third, "e3", 2)).toEqual({ repo: "acme/shop", request: "Third." });

    // 一時間を過ぎた code では送らない。
    const stale = await pending.add(session, "acme/shop", "Stale.");
    await pool.query(`UPDATE ${schema}.secretary_pending SET created = now() - interval '61 minutes' WHERE session_id = $1 AND code = $2`, [session, stale]);
    expect(await pending.claim(session, stale, "e4", 10)).toBe("unknown");
  });

  it("labels formica's notes in the conversation apart from what the person said", async () => {
    const session = `secretary:${randomUUID().slice(0, 8)}`;
    const rows = [
      { kind: "user", text: "hi" },
      { kind: "tool", text: "ignored" },
      { kind: "user", text: "[Schedule] It is time." },
      { kind: "user", text: "[formica] Request secretary:a:1 was sent to triage." },
      { kind: "talk", text: "Done." },
    ];
    for (const [i, row] of rows.entries()) {
      await pool.query(`INSERT INTO ${schema}.secretary_log (session_id, i, meta, text) VALUES ($1, $2, $3, $4)`, [session, i, JSON.stringify({ kind: row.kind, date: "2026-12-08T00:00:00.000Z" }), JSON.stringify(row.text)]);
    }
    const found = await chatSince(pool, schema, session, -1);
    expect(found.messages.map((m) => m.kind)).toEqual(["user", "note", "note", "talk"]);
    expect(found.next).toBe(4);
  });
});
