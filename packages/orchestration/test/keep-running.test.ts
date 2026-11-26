import { describe, expect, it } from "vitest";
import { CONTROL_LIMITS, keepRunning } from "../src/worker.ts";

describe("keepRunning", () => {
  it("落ちた役割の worker を投げずに動かし直し、止める知らせで終わる", async () => {
    const stop = new AbortController();
    const logged: string[] = [];
    let runs = 0;
    const run = () => {
      runs++;
      // Agent を消された役割の namespace は拒まれ続ける。三度目で止める知らせを送る。
      if (runs === 3) stop.abort();
      return Promise.reject(new Error("PermissionDenied"));
    };
    await expect(keepRunning("meta", run, { signal: stop.signal, retryMs: 1, log: (m) => void logged.push(m) })).resolves.toBeUndefined();
    expect(runs).toBe(3);
    expect(logged).toEqual(["a role's worker failed; starting it again", "a role's worker failed; starting it again"]);
  });

  it("止める知らせが来ていれば、待たずに終わる", async () => {
    const stop = new AbortController();
    let runs = 0;
    const run = () => {
      runs++;
      stop.abort();
      return Promise.resolve();
    };
    await keepRunning("pm", run, { signal: stop.signal, retryMs: 60_000 });
    expect(runs).toBe(1);
  });

  it("動かし直しを待ち終えるたびに、止める知らせの聞き手を外す", async () => {
    const stop = new AbortController();
    let added = 0;
    let removed = 0;
    const signal = {
      get aborted() {
        return stop.signal.aborted;
      },
      addEventListener: (...args: Parameters<AbortSignal["addEventListener"]>) => (added++, stop.signal.addEventListener(...args)),
      removeEventListener: (...args: Parameters<AbortSignal["removeEventListener"]>) => (removed++, stop.signal.removeEventListener(...args)),
    } as unknown as AbortSignal;
    let runs = 0;
    await keepRunning("meta", () => (++runs === 5 && stop.abort(), Promise.reject(new Error("PermissionDenied"))), { signal, retryMs: 1 });
    expect(runs).toBe(5);
    // 四回待ち終え、どの聞き手も外した。五回目で止めたので、待たずに終わる。
    expect(added).toBe(4);
    expect(removed).toBe(4);
  });
});

describe("CONTROL_LIMITS", () => {
  it("一つの役割の control の worker が使えるのを、dispatcher の DB の pool の半分より少なくする", () => {
    // dispatcher の process の pool は 20 の接続を持つ (packages/harness/src/main.ts)。
    expect(CONTROL_LIMITS.maxConcurrentActivityTaskExecutions).toBeLessThan(20 / 2);
    expect(CONTROL_LIMITS.maxActivitiesPerSecond).toBeGreaterThan(0);
  });
});
