import { describe, expect, it } from "vitest";
import { keepRunning } from "../src/worker.ts";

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
});
