import { MemoryObjectStore } from "@formica/core";
import { MIGRATIONS } from "@formica/storage-postgres";
import { describe, expect, it } from "vitest";
import { checkSchemaVersion, clearRun, markRunFailed, readRunReport, REPORTED, spendWatch, stopReason, watchStopMark } from "../src/loops/run-marks.ts";

describe("the marks one evaluation run leaves for its other job", () => {
  it("lets the scorer stop waiting once the runner says it failed", async () => {
    const run = new MemoryObjectStore();
    expect(await readRunReport(run, () => Promise.resolve(undefined))).toBeUndefined();
    await markRunFailed(run, new Error("the evaluation schema is at migration 7"));
    await expect(readRunReport(run, () => Promise.resolve(undefined))).rejects.toThrow(/the run failed: .*migration 7/);
  });

  it("leaves a stop mark and stops scoring when the candidate spent too much", async () => {
    const run = new MemoryObjectStore();
    await expect(readRunReport(run, () => Promise.resolve("the candidate spent 40.00 USD"))).rejects.toThrow(/spent 40/);
    expect(new TextDecoder().decode(await run.get("stop.json"))).toContain("spent 40");
  });

  it("returns the runner's report when it is there", async () => {
    const run = new MemoryObjectStore();
    await run.put("report.json", JSON.stringify({ cost: 3, mains: [] }));
    expect(await readRunReport(run, () => Promise.resolve(undefined))).toEqual({ cost: 3, mains: [] });
  });

  it("clears the run's store after scoring but keeps the stop mark, so a candidate still running is stopped", async () => {
    const run = new MemoryObjectStore();
    await run.put("report.json", "{}");
    await run.put("bundles/x.bundle", "b");
    await run.put("stop.json", "{}");
    await clearRun(run);
    expect(await run.list("")).toEqual(["stop.json"]);
  });

  it("tells a stop for scoring a finished run apart from a stop for overspending", async () => {
    const run = new MemoryObjectStore();
    expect(await stopReason(run)).toBeUndefined();
    await run.put("stop.json", JSON.stringify({ at: 1, reason: REPORTED }));
    expect(await stopReason(run)).toBe(REPORTED);
    await run.put("stop.json", JSON.stringify({ at: 1, reason: "the candidate spent 40.00 USD" }));
    expect(await stopReason(run)).not.toBe(REPORTED);
  });

  it("stops the candidate once the stop mark appears", async () => {
    const run = new MemoryObjectStore();
    let stopped = 0;
    const unwatch = watchStopMark(run, () => stopped++, 5);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(0);
    await run.put("stop.json", "{}");
    await new Promise((resolve) => setTimeout(resolve, 30));
    unwatch();
    expect(stopped).toBeGreaterThan(0);
  });

  it("refuses an evaluation schema made by another migration version", async () => {
    const client = (version: number) => ({ query: <R>() => Promise.resolve({ rows: [{ version }] as R[] }) });
    const latest = MIGRATIONS.at(-1)!.version;
    await checkSchemaVersion(client(latest), "formica_eval_x");
    await expect(checkSchemaVersion(client(latest - 1), "formica_eval_x")).rejects.toThrow(/build the evaluator image/);
  });
});

describe("spendWatch", () => {
  it("counts the candidate's spending from the evaluation mark and stops it only past 1.25 times its budget, reading the records every five minutes", async () => {
    let clock = 1_000_000;
    let spent = 12;
    const asked: [number, number][] = [];
    const watch = spendWatch({ budget: 10, markedAt: () => Promise.resolve(500_000), spent: (from, to) => (asked.push([from, to]), Promise.resolve(spent)), now: () => clock });
    expect(await watch()).toBeUndefined();
    expect(asked).toEqual([[500_000, 1_000_000]]);
    // 五分たつまでは記録を読み直さない。
    spent = 13;
    clock += 60_000;
    expect(await watch()).toBeUndefined();
    expect(asked).toHaveLength(1);
    clock += 4 * 60_000;
    expect(await watch()).toMatch(/spent 13\.00 USD, over 1\.25 times its budget of 10 USD/);
    expect(asked.at(-1)).toEqual([500_000, clock]);
  });

  it("does not watch an evaluation without a budget or without its mark", async () => {
    const spent = () => Promise.resolve(1_000);
    expect(await spendWatch({ budget: Number.NaN, markedAt: () => Promise.resolve(1), spent })()).toBeUndefined();
    expect(await spendWatch({ budget: 10, markedAt: () => Promise.resolve(undefined), spent })()).toBeUndefined();
  });
});
