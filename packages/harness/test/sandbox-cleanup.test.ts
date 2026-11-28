import type { KubeObjects } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { releaseRunnerSandboxes } from "../src/loops/sandbox-cleanup.ts";

describe("the scorer's clean-up of the runner's sandboxes", () => {
  it("releases every claim in the runner's namespace, labelled by the run or not", async () => {
    const claims = new Map([
      ["labelled", { metadata: { name: "labelled", labels: { "formica.dev/evaluation": "run-1-replay" } } }],
      ["unlabelled", { metadata: { name: "unlabelled" } }],
    ]);
    const selectors: string[] = [];
    const api: KubeObjects = {
      create: () => Promise.resolve(),
      get: () => Promise.resolve(undefined),
      mergePatch: () => Promise.resolve(),
      delete: (_g, _p, name) => (claims.delete(name), Promise.resolve()),
      list: (_g, _p, selector) => (selectors.push(selector), Promise.resolve([...claims.values()])),
    };
    expect(await releaseRunnerSandboxes(api, () => undefined)).toBe(2);
    expect(claims.size).toBe(0);
    // label では絞らない。候補は label を付けない claim も作れる。
    expect(selectors).toEqual([""]);
  });

  it("keeps going when one claim cannot be released", async () => {
    const logs: string[] = [];
    const api: KubeObjects = {
      create: () => Promise.resolve(),
      get: () => Promise.resolve(undefined),
      mergePatch: () => Promise.resolve(),
      delete: (_g, _p, name) => (name === "stuck" ? Promise.reject(new Error("conflict")) : Promise.resolve()),
      list: () => Promise.resolve([{ metadata: { name: "stuck" } }, { metadata: { name: "fine" } }]),
    };
    expect(await releaseRunnerSandboxes(api, (m) => logs.push(m))).toBe(1);
    expect(logs).toEqual(["could not release a runner's sandbox"]);
  });
});
