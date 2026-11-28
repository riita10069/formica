import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { MemoryObjectStore, textOf } from "@formica/core";
import { describe, expect, it } from "vitest";
import { OpaAdoption } from "../src/loops/adoption.ts";

const dir = fileURLToPath(new URL("../../../fixed-layer/examples/adoption/", import.meta.url));
const policies = async () => {
  const out: Record<string, string> = {};
  for (const name of await readdir(dir)) if (name.endsWith(".rego") && !name.endsWith("_test.rego")) out[name] = await readFile(`${dir}${name}`, "utf8");
  return out;
};

describe("OpaAdoption", () => {
  it("adopts or rejects by the fixed layer's Rego and keeps a decision log", async () => {
    const log = new MemoryObjectStore();
    const adoption = new OpaAdoption({ policies, log, now: () => new Date("2026-11-24T00:00:00Z") });
    const good = await adoption.decide("outer", {
      baseline: { satisfaction: 0.8, cost: 10, regression: { passed: 0, total: 1, results: { "acme/shop:a": false } } },
      candidate: { satisfaction: 0.9, cost: 10, regression: { passed: 1, total: 1, results: { "acme/shop:a": true } } },
    });
    expect(good).toEqual({ allow: true, reasons: [] });
    const bad = await adoption.decide("meta", {
      old: { satisfaction: 0.7, cost: 40, budget: 50, events: 10 },
      new: { satisfaction: 0.7, cost: 70, budget: 50, events: 10 },
      change: { paths: ["fixed-layer/schema/formica.cedarschema"] },
    });
    expect(bad.allow).toBe(false);
    expect(bad.reasons).toHaveLength(3);
    const entry = JSON.parse(textOf(await log.get("decisions/meta/2026-11-24T00:00:00.000Z.json"))!) as { decision: unknown; policyDigest: string };
    expect(entry.decision).toEqual(bad);
    expect(entry.policyDigest).toMatch(/^[0-9a-f]{64}$/);
  });

  it("rejects when the policy gives no decision", async () => {
    const adoption = new OpaAdoption({ policies: () => Promise.resolve({ "empty.rego": "package other\n" }), log: new MemoryObjectStore() });
    expect(await adoption.decide("outer", {})).toEqual({ allow: false, reasons: ["the adoption policy returned no decision"] });
  });
});
