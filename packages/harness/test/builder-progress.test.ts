import { describe, expect, it } from "vitest";
import { afterBuild, MAX_CONSECUTIVE_FAILURES, planDigest, resumable } from "../src/roles/builder.ts";
import { MemoryObjectStore } from "@formica/core";
import { answeredSince, blockedKey, readBlocked } from "../src/roles/builder-doc.ts";

const start = { builds: 0, cost: 0, index: 0, failures: 0 };

describe("builder progress", () => {
  it("keeps the summaries a dense array when the work began before summaries were kept, since durable state refuses holes", () => {
    // slidev-spot の #26 は、証拠を残す版の前に始まり、8 件目で summaries[7] だけを書いて穴を作り、checkpoint を書けずに止まった。
    const passed = afterBuild({ ...start, index: 7, builds: 7 }, { status: "done", sha: "abc", bundleKey: "b", summary: "item 8" });
    const summaries = (passed.progress as { summaries?: string[] }).summaries ?? [];
    expect(summaries).toEqual(["", "", "", "", "", "", "", "item 8"]);
    expect(Reflect.ownKeys(summaries)).toHaveLength(summaries.length + 1);
  });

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
    // 確かめの命令そのものを流せなかった run が続けば、plan を割っても直らない。
    const sandbox = afterBuild({ ...start, infra: MAX_CONSECUTIVE_FAILURES - 1 }, { status: "failed", infra: true, reason: "test: exec into formica-sandbox/p failed: Unexpected server response: 403" });
    expect(sandbox.replan).toBeUndefined();
    expect(sandbox.infra).toContain("the sandbox could not run commands at item 1");
    expect(sandbox.infra).toContain("403");
  });
});

describe("builder progress after a sandbox fault", () => {
  it("does not count a run the sandbox interrupted as a failure or a builder run, and stops only when the faults repeat", () => {
    const stuck = { ...start, builds: 4, failures: MAX_CONSECUTIVE_FAILURES - 1 };
    const once = afterBuild(stuck, { status: "failed", infra: true, reason: "Connection closed" });
    expect([once.replan, once.infra]).toEqual([undefined, undefined]);
    expect(once.progress).toMatchObject({ builds: 4, failures: MAX_CONSECUTIVE_FAILURES - 1, infra: 1 });
    let p = once.progress;
    let stop: string | undefined;
    for (let i = 1; i < MAX_CONSECUTIVE_FAILURES && stop === undefined; i++) {
      const r = afterBuild(p, { status: "failed", infra: true, reason: "Connection closed" });
      p = r.progress;
      stop = r.infra;
    }
    expect(stop).toContain("Connection closed");
    expect(p.builds).toBe(4);
    // 作業の run が一度でも回れば、基盤の故障の数えは初めからになる。
    expect(afterBuild({ ...start, infra: 2 }, { status: "done", sha: "a", bundleKey: "b" }).progress.infra).toBe(0);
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

describe("a push GitHub keeps refusing", () => {
  it("keeps the issue for a person until a trusted person comments after the refusal", async () => {
    // slidev-spot の #40 は、App に workflows の権限が無く、ci.yml を含む push を GitHub が断った。取り直すと plan を最初から
    // 作り直し、最後の push でまた断られる。
    const objects = new MemoryObjectStore();
    expect(await readBlocked(objects, "acme/shop", 40)).toBeUndefined();
    await objects.put(blockedKey("acme/shop", 40), JSON.stringify({ reason: "no workflows permission", after: 10 }));
    const blocked = await readBlocked(objects, "acme/shop", 40);
    expect(blocked).toEqual({ reason: "no workflows permission", after: 10 });
    const trusted = (login: string) => login === "riita10069";
    expect(answeredSince(blocked!, [{ id: 9, login: "riita10069" }, { id: 11, login: "formica-bot[bot]" }], trusted)).toBe(false);
    expect(answeredSince(blocked!, [{ id: 12, login: "riita10069", edited: true }], trusted)).toBe(false);
    expect(answeredSince(blocked!, [{ id: 12, login: "riita10069" }], trusted)).toBe(true);
  });
});

describe("resuming a refused push", () => {
  it("resumes only the progress of a plan that passed every item, and keeps the bundle and the evidence", () => {
    const last = { sha: "e985da7", bundleKey: "bundles/b" };
    expect(resumable({ index: 8, builds: 9, failures: 0, cost: 11, last, summaries: ["a"], evidence: ["e"] }, 8)).toEqual({ index: 8, builds: 0, failures: 0, cost: 0, last, summaries: ["a"], evidence: ["e"] });
    // 途中まで通した進み具合も、その続きから始める。slidev-spot の #6 は項目 4 まで通して止まり、取り直すたびに項目 1 から作り直した。
    expect(resumable({ index: 4, builds: 9, failures: 2, cost: 11, last }, 8)).toEqual({ index: 4, builds: 0, failures: 0, cost: 0, last });
    expect(resumable({ index: 0, builds: 9, failures: 0, cost: 11, last }, 8)).toBeUndefined();
    expect(resumable({ index: 9, builds: 9, failures: 0, cost: 11, last }, 8)).toBeUndefined();
    expect(resumable({ index: 8, builds: 9, failures: 0, cost: 11 }, 8)).toBeUndefined();
    expect(resumable(undefined, 8)).toBeUndefined();
  });

  it("reads a cleared mark as no mark", async () => {
    const objects = new MemoryObjectStore();
    await objects.put(blockedKey("acme/shop", 40), JSON.stringify({ cleared: true }));
    expect(await readBlocked(objects, "acme/shop", 40)).toBeUndefined();
  });
});

describe("the plan digest", () => {
  it("tells a changed plan from the same plan", () => {
    const a = [{ title: "one", detail: "x" }];
    expect(planDigest(a as never)).toBe(planDigest([{ title: "one", detail: "x" }] as never));
    expect(planDigest(a as never)).not.toBe(planDigest([{ title: "one", detail: "y" }] as never));
  });
});

describe("a review that only says scenarios could not be set up", () => {
  it("asks nothing of the builder", async () => {
    const { onlyUnobservable } = await import("../src/roles/builder.ts");
    const { UNOBSERVABLE_LINE } = await import("../src/roles/judge.ts");
    const body = (lines: string[]) => `<!-- formica:changes-requested -->\nReviewed x.\n\n<!-- formica:critique -->\n${lines.map((l) => `- ${l}`).join("\n")}\n<!-- formica:critique-end -->`;
    expect(onlyUnobservable(body([UNOBSERVABLE_LINE, UNOBSERVABLE_LINE]))).toBe(true);
    expect(onlyUnobservable(body([UNOBSERVABLE_LINE, "the cli probe did not observe what the scenario expects"]))).toBe(false);
    expect(onlyUnobservable("no critique")).toBe(false);
  });
});

describe("a run that ended because the model was unavailable", () => {
  it("is told apart from a run that did not finish its item", async () => {
    const { providerUnavailable } = await import("../src/roles/builder.ts");
    expect(providerUnavailable({ status: "unanswered", reason: "Service unavailable: Bedrock is unable to process your request." })).toMatch(/Service unavailable/);
    expect(providerUnavailable({ status: "unanswered", reason: "ThrottlingException: Too many tokens" })).toBeDefined();
    expect(providerUnavailable({ status: "unanswered", reason: "no answer" })).toBeUndefined();
    // Pi Durable は model_error の文を detail に置く。#78 は reason だけを見て、Bedrock の停止を plan の失敗に数えた。
    expect(providerUnavailable({ status: "unanswered", reason: "model_error", detail: "Service unavailable: Bedrock is unable to process your request." })).toMatch(/Service unavailable/);
    expect(providerUnavailable({ status: "unanswered", reason: "model_error", detail: "ValidationException: prompt is too long" })).toBeUndefined();
    expect(providerUnavailable({ status: "done", reason: "Service unavailable" })).toBeUndefined();
    expect(providerUnavailable(undefined)).toBeUndefined();
  });
});
