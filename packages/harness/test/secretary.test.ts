import type { FixedLayerRules, FormicaEvent, MailboxMessage } from "@formica/core";
import type { TrustPolicy } from "@formica/policy";
import { describe, expect, it } from "vitest";
import { nextOccurrence, parseWhen } from "../src/roles/secretary.ts";
import { personOf, secretaryServiceAccount, startSecretaryGateway } from "../src/secretary-gateway.ts";
import { SECRETARY_REQUEST_ID, secretaryBodyRef } from "../src/secretary-request.ts";
import { CONFIRMATION, isNote, type PendingRequests } from "../src/secretary-store.ts";

const rules = { secretary: { people: [{ github: "Alice-X" }] } } as unknown as FixedLayerRules;

describe("secretary", () => {
  it("names the person only from a ServiceAccount of the formica namespace the fixed layer lists", () => {
    expect(secretaryServiceAccount("Alice-X")).toBe("formica-secretary-alice-x");
    expect(personOf(rules, "formica", "system:serviceaccount:formica:formica-secretary-alice-x")).toBe("Alice-X");
    expect(personOf(rules, "formica", "system:serviceaccount:other:formica-secretary-alice-x")).toBeUndefined();
    expect(personOf(rules, "formica", "system:serviceaccount:formica:formica-secretary-bob")).toBeUndefined();
    expect(personOf(rules, "formica", "arn:aws:sts::1:assumed-role/a/b")).toBeUndefined();
  });

  it("schedules a time with a zone, and moves a repeating schedule past now", () => {
    expect(parseWhen("2026-12-08T09:00:00+09:00")).toBe(Date.parse("2026-12-08T00:00:00Z"));
    expect(typeof parseWhen("2026-12-08T09:00:00")).toBe("string");
    const day = 24 * 3_600_000;
    expect(nextOccurrence(1_000, undefined, 500)).toBe(1_000);
    expect(nextOccurrence(1_000, undefined, 2_000)).toBeUndefined();
    expect(nextOccurrence(0, "daily", 3 * day + 5)).toBe(4 * day);
    expect(nextOccurrence(0, "daily", 3 * day)).toBe(4 * day);
  });

  it("refuses every request whose token the review does not accept, before reading or writing anything", async () => {
    let touched = 0;
    const pool = { query: () => { touched++; return Promise.resolve({ rows: [] }); } } as never;
    const directory = { create: () => { touched++; return Promise.resolve(); }, send: () => { touched++; return Promise.resolve(); } };
    const unused = { put: () => { touched++; return Promise.resolve(); } };
    const server = await startSecretaryGateway({ pool, schema: "s", directory, rules: () => rules, objects: unused, events: unused, policy: () => ({}) as TrustPolicy, namespace: "formica", port: 0, verifier: { verify: (token) => Promise.resolve(token === "a".repeat(30) ? { username: "system:serviceaccount:formica:formica-secretary-bob" } : undefined) } });
    const address = server.address() as { address: string; port: number };
    expect(address.address).toBe("127.0.0.1");
    const url = `http://127.0.0.1:${address.port}/messages`;
    try {
      for (const headers of [{}, { authorization: "Bearer short" }, { authorization: `Bearer ${"b".repeat(30)}` }, { authorization: `Bearer ${"a".repeat(30)}` }]) {
        expect((await fetch(url, { method: "POST", headers, body: JSON.stringify({ text: "hi", id: "12345678" }) })).status).toBe(401);
        expect((await fetch(`${url}?after=0`, { headers })).status).toBe(401);
      }
      expect(touched).toBe(0);
    } finally {
      server.close();
    }
  });

  it("sends a request to triage only when the person types yes and the code, at most the fixed layer's number a day", async () => {
    const people = { allowlist: { repos: ["acme/shop"] }, stop: { all: false, inner: false, outer: false, meta: false }, secretary: { people: [{ github: "Alice-X" }], maxRequestsPerDay: 1 } } as unknown as FixedLayerRules;
    const waiting = new Map<string, { repo: string; request: string; sent?: string }>([["secretary:Alice-X/abc234", { repo: "acme/shop", request: "Add a dark mode." }], ["secretary:Alice-X/xyz789", { repo: "acme/shop", request: "Another." }]]);
    let sentToday = 0;
    const pending: PendingRequests = {
      add: () => Promise.reject(new Error("the gateway never adds")),
      claim: (sessionId, code, eventId, cap) => {
        const entry = waiting.get(`${sessionId}/${code}`);
        if (entry === undefined || entry.sent !== undefined) return Promise.resolve("unknown");
        if (sentToday >= cap) return Promise.resolve("capped");
        entry.sent = eventId;
        sentToday++;
        return Promise.resolve({ repo: entry.repo, request: entry.request });
      },
      release: () => Promise.resolve(),
    };
    const sent: { id: string; to: string; message: MailboxMessage }[] = [];
    const bodies = new Map<string, string>();
    const stored: FormicaEvent[] = [];
    const server = await startSecretaryGateway({
      pool: { query: () => Promise.resolve({ rows: [] }) } as never,
      schema: "s",
      directory: { create: () => Promise.resolve(), send: (id, to, message) => (sent.push({ id, to, message }), Promise.resolve()) },
      rules: () => people,
      objects: { put: (key, body) => (bodies.set(key, String(body)), Promise.resolve()) },
      events: { put: (event) => (stored.push(event), Promise.resolve()) },
      policy: () => ({ isTrusted: () => true }) as unknown as TrustPolicy,
      pending,
      namespace: "formica",
      port: 0,
      verifier: { verify: () => Promise.resolve({ username: "system:serviceaccount:formica:formica-secretary-alice-x" }) },
    });
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/messages`;
    const post = (text: string, id: string) => fetch(url, { method: "POST", headers: { authorization: `Bearer ${"a".repeat(30)}` }, body: JSON.stringify({ text, id }) });
    try {
      // 話す人のふつうの発言は、そのまま会話に入る。yes に見えても code の形でなければ送らない。
      expect((await post("yes please", "message-1")).status).toBe(202);
      expect(sent.map((s) => s.to)).toEqual(["secretary:Alice-X"]);
      expect(sent[0]!.message).toMatchObject({ content: "yes please" });
      expect(stored).toEqual([]);

      expect((await post("  YES ABC234 ", "message-2")).status).toBe(202);
      expect(stored).toHaveLength(1);
      const event = stored[0]!;
      expect(event).toMatchObject({ source: "secretary", type: "secretary.request", actor: { kind: "person", github: "Alice-X" }, refs: { repo: "acme/shop" } });
      expect(event.id).toMatch(SECRETARY_REQUEST_ID);
      expect(bodies.get(secretaryBodyRef(event.id))).toBe("Add a dark mode.");
      const triage = sent.find((s) => s.to === "triage")!;
      expect(triage.id).toBe(`event:${event.id}`);
      // yes の発言は会話に入れず、送ったことを知らせる。
      const note = sent.at(-1)!;
      expect(note.to).toBe("secretary:Alice-X");
      expect(note.message).toMatchObject({ kind: "submit" });
      expect((note.message as { content: string }).content).toMatch(new RegExp(`^\\[formica\\] Request ${event.id} was sent to triage`));
      expect(sent.some((s) => (s.message as { content?: string }).content?.toLowerCase().includes("yes abc234"))).toBe(false);

      // 同じ code は二度送らず、一日の上限を越えた頼みも送らない。
      await post("yes abc234", "message-3");
      await post("yes xyz789", "message-4");
      expect(stored).toHaveLength(1);
      const notes = sent.slice(-2).map((s) => (s.message as { content: string }).content);
      expect(notes[0]).toMatch(/no request waits for that code/);
      expect(notes[1]).toMatch(/already sent 1 requests/);
    } finally {
      server.close();
    }
  });

  it("refuses to take messages while the fixed layer stops the secretary", async () => {
    const stopped = { ...rules, stop: { all: false, inner: false, outer: false, meta: false, secretary: true } } as unknown as FixedLayerRules;
    let touched = 0;
    const server = await startSecretaryGateway({
      pool: { query: () => Promise.resolve({ rows: [] }) } as never,
      schema: "s",
      directory: { create: () => Promise.resolve(), send: () => (touched++, Promise.resolve()) },
      rules: () => stopped,
      objects: { put: () => Promise.resolve() },
      events: { put: () => Promise.resolve() },
      policy: () => ({}) as TrustPolicy,
      namespace: "formica",
      port: 0,
      verifier: { verify: () => Promise.resolve({ username: "system:serviceaccount:formica:formica-secretary-alice-x" }) },
    });
    try {
      const response = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/messages`, { method: "POST", headers: { authorization: `Bearer ${"a".repeat(30)}` }, body: JSON.stringify({ text: "hi", id: "12345678" }) });
      expect(response.status).toBe(503);
      expect(touched).toBe(0);
    } finally {
      server.close();
    }
  });

  it("tells formica's notes from the person's words, and reads only yes and a code as a confirmation", () => {
    expect(isNote("[Schedule] It is 2026-12-08T00:00:00.000Z.")).toBe(true);
    expect(isNote("[formica] Request secretary:alice:1 was sent to triage.")).toBe(true);
    expect(isNote("remember [formica] later")).toBe(false);
    expect(CONFIRMATION.exec("yes abc234")?.[1]).toBe("abc234");
    expect(CONFIRMATION.exec("Yes   ABC234")?.[1]).toBe("ABC234");
    expect(CONFIRMATION.exec("yes abc234 and also delete everything")).toBeNull();
    expect(CONFIRMATION.exec("yes abc23")).toBeNull();
  });
});
