import { describe, expect, it } from "vitest";
import { ScopedSandboxProvider, type SandboxProvider } from "../src/index.ts";

describe("ScopedSandboxProvider", () => {
  it("keeps two evaluations apart even when their sessions have the same name, and releases everything at the end", async () => {
    const claimed: string[] = [];
    const released: string[] = [];
    const inner: SandboxProvider = {
      claim: (key) => (claimed.push(key), Promise.resolve({ key, workdir: "/w", daemonCommand: () => Promise.resolve([]) })),
      pause: () => Promise.resolve(),
      release: (key) => (released.push(key), Promise.resolve()),
    };
    const benchmark = new ScopedSandboxProvider(inner, "outer-1-builder-2-score");
    const baseline = new ScopedSandboxProvider(inner, "outer-1-builder-baseline-score");
    await benchmark.claim("regression-acme/shop", { pool: "node" });
    await baseline.claim("regression-acme/shop", { pool: "node" });
    expect(new Set(claimed).size).toBe(2);
    await benchmark.releaseAll();
    expect(released).toEqual(["outer-1-builder-2-score/regression-acme/shop"]);
  });
});
