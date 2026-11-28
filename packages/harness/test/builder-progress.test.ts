import { describe, expect, it } from "vitest";
import { afterBuild, MAX_CONSECUTIVE_FAILURES } from "../src/roles/builder.ts";

const start = { builds: 0, cost: 0, index: 0, failures: 0 };

describe("builder progress", () => {
  it("moves to the next item when a run passes and retries the same item when it fails", () => {
    const passed = afterBuild(start, { status: "done", sha: "abc", bundleKey: "b" });
    expect(passed.progress).toMatchObject({ index: 1, failures: 0, last: { sha: "abc" } });
    const failed = afterBuild(start, { status: "failed", reason: "test: 1 failing" });
    expect(failed.progress).toMatchObject({ index: 0, failures: 1 });
    expect(failed.replan).toBeUndefined();
  });

  it("asks for a smaller plan after repeated failures of the code, but names a sandbox fault as such, with its reason", () => {
    const stuck = { ...start, failures: MAX_CONSECUTIVE_FAILURES - 1 };
    const code = afterBuild(stuck, { status: "failed", reason: "test: 1 failing" });
    expect(code.replan).toBe("the plan stopped making progress at item 1");
    expect(code.infra).toBeUndefined();
    // 確かめの命令そのものを流せなかった run は、plan を割っても直らない。
    const sandbox = afterBuild(stuck, { status: "failed", infra: true, reason: "test: exec into formica-sandbox/p failed: Unexpected server response: 403" });
    expect(sandbox.replan).toBeUndefined();
    expect(sandbox.infra).toContain("the sandbox could not run commands at item 1");
    expect(sandbox.infra).toContain("403");
  });
});

describe("sandbox fault", () => {
  it("names a sandbox that cannot run commands, and stays quiet for one that can", async () => {
    const { BACKGROUND_CONTEXT } = await import("@earendil-works/chord/context");
    const { sandboxFault } = await import("../src/extensions/ralph.ts");
    const dead = { exec: () => Promise.resolve({ ok: false as const, error: new Error("exec into formica-sandbox/p failed: Unexpected server response: 403") }) };
    const alive = { exec: () => Promise.resolve({ ok: true as const, value: { exitCode: 0 } }) };
    expect(await sandboxFault(dead as never, BACKGROUND_CONTEXT)).toContain("403");
    expect(await sandboxFault(alive as never, BACKGROUND_CONTEXT)).toBeUndefined();
  });
});
