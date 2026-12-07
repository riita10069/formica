import type { FixedLayerRules } from "@formica/core";
import { describe, expect, it } from "vitest";
import { nextOccurrence, parseWhen } from "../src/roles/secretary.ts";
import { personOf, secretaryServiceAccount, startSecretaryGateway } from "../src/secretary-gateway.ts";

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
    const server = await startSecretaryGateway({ pool, schema: "s", directory, rules: () => rules, namespace: "formica", port: 0, verifier: { verify: (token) => Promise.resolve(token === "a".repeat(30) ? { username: "system:serviceaccount:formica:formica-secretary-bob" } : undefined) } });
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
});
