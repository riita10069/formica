import { MemoryObjectStore } from "@formica/core";
import { MIGRATIONS } from "@formica/storage-postgres";
import { describe, expect, it } from "vitest";
import { checkSchemaVersion, clearRun, markRunFailed, readRunReport, REPORTED, stopReason, watchStopMark } from "../src/loops/run-marks.ts";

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
