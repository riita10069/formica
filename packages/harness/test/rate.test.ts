import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";
import { describe, expect, it } from "vitest";
import { budgetHooks, budgetRefusal, estimateTokens, rateHooks, usedTokens, type CallWindow } from "../src/extensions/rate.ts";
import { isDeskSession } from "../src/roles/common.ts";
import { deskSession } from "../src/roles/planner.ts";

describe("rate extension", () => {
  it("estimates a request by its body and its output limit, and counts every kind of token a reply used", () => {
    expect(estimateTokens({ messages: ["x".repeat(400)], inferenceConfig: { maxTokens: 1000 } })).toBeGreaterThan(1100);
    // スクショの base64 は文字の数でなく、一枚およそ 1600 token と数える。
    const screenshot = { type: "image", source: { bytes: "iVBORw0KGgo".padEnd(2_000_000, "A") } };
    const estimate = estimateTokens({ messages: [{ content: [screenshot, screenshot] }], inferenceConfig: { maxTokens: 1000 } });
    expect(estimate).toBeGreaterThan(2 * 1_600);
    expect(estimate).toBeLessThan(10_000);
    const raw = { type: "image", source: { bytes: new Uint8Array(1_000_000) } };
    expect(estimateTokens({ messages: [{ content: [raw] }], inferenceConfig: { maxTokens: 1000 } })).toBeLessThan(5_000);
    expect(usedTokens({ input: 10, output: 5, cacheRead: 100, cacheWrite: 20 })).toBe(135);
  });

  it("waits for room in the model's window before each call, then records what the call used", async () => {
    const reserved: { estimate: number; model: string }[] = [];
    const finished: [number, number][] = [];
    let refusals = 2;
    const window: CallWindow = {
      tryReserve: (call) => {
        if (refusals-- > 0) return Promise.resolve(undefined);
        reserved.push({ estimate: call.estimate, model: call.model });
        return Promise.resolve(reserved.length);
      },
      finish: (id, used) => {
        finished.push([id, used]);
        return Promise.resolve();
      },
    };
    const slept: number[] = [];
    const hooks = rateHooks({ window, role: "builder", holder: "pod-a", limits: () => ({ opus: { tpm: 1000, concurrency: 1 } }), sleep: (ms) => (slept.push(ms), Promise.resolve()) });
    const api = { conversationId: 1 };
    await hooks.beforeProviderRequest({ model: { id: "opus" }, payload: { messages: ["hi"], inferenceConfig: { maxTokens: 100 } } }, api);
    // 窓に空きが無い間は二度待ち、空いてから呼んだ。
    expect(slept).toHaveLength(2);
    expect(reserved).toEqual([{ estimate: estimateTokens({ messages: ["hi"], inferenceConfig: { maxTokens: 100 } }), model: "opus" }]);
    await hooks.afterResponse({ usage: { input: 3, output: 7 } }, api);
    expect(finished).toEqual([[1, 10]]);
    // 上限の無いモデルは絞らない。
    await hooks.beforeProviderRequest({ model: { id: "other" }, payload: {} }, api);
    expect(reserved).toHaveLength(1);
    // 答えが来ないまま次の呼び出しが来たら、前の記録を閉じてから新しく取る。
    await hooks.beforeProviderRequest({ model: { id: "opus" }, payload: {} }, api);
    await hooks.beforeProviderRequest({ model: { id: "opus" }, payload: {} }, api);
    expect(finished.at(-1)).toEqual([2, 0]);
  });
});

describe("budget extension", () => {
  const request = { model: { id: "opus" }, payload: {} };

  it("refuses the next call once the session's spend is over the limit, and reads the spend only every few calls", async () => {
    const reads: number[] = [];
    let stored = 1;
    const hooks = budgetHooks({ limit: () => 5, every: 3, spent: () => (reads.push(stored), Promise.resolve(stored)) });
    const api = { conversationId: "c1" };
    await hooks.beforeProviderRequest(request, api);
    expect(reads).toEqual([1]);
    // 間の呼び出しは記録を読まず、答えが報告した cost を足して追う。
    hooks.afterResponse({ usage: { cost: { total: 3 } } }, api);
    await hooks.beforeProviderRequest(request, api);
    hooks.afterResponse({ usage: { cost: { total: 2 } } }, api);
    // 1 + 3 + 2 = 6 USD で上限の 5 USD を越えたので、読み直す前でも送らずに断る。
    await expect(hooks.beforeProviderRequest(request, api)).rejects.toThrow(budgetRefusal("the task", 6, 5));
    expect(reads).toEqual([1]);
    // 断ったあとは次の呼び出しで読み直す。記録に残った額が上限の内なら通す。
    stored = 4;
    await hooks.beforeProviderRequest(request, api);
    expect(reads).toEqual([1, 4]);
  });

  it("reads the spend again after every few calls, and keeps conversations apart", async () => {
    let stored = 0;
    let reads = 0;
    const hooks = budgetHooks({ limit: () => 5, every: 2, spent: () => (reads++, Promise.resolve(stored)) });
    await hooks.beforeProviderRequest(request, { conversationId: "a" });
    await hooks.beforeProviderRequest(request, { conversationId: "a" });
    stored = 9;
    // 別の会話は自分で読むので、初めの呼び出しから断る。
    await expect(hooks.beforeProviderRequest(request, { conversationId: "b" })).rejects.toThrow(/out of budget/);
    // a は二回呼んだので、三回目の前に読み直し、別の Pod の分も入った額で断る。
    await expect(hooks.beforeProviderRequest(request, { conversationId: "a" })).rejects.toThrow(/out of budget/);
    expect(reads).toBe(3);
  });

  it("does not limit without a budget, and keeps calling when the spend cannot be read", async () => {
    let reads = 0;
    const open = budgetHooks({ limit: () => undefined, spent: () => (reads++, Promise.resolve(100)) });
    await open.beforeProviderRequest(request, { conversationId: 1 });
    expect(reads).toBe(0);
    const logged: string[] = [];
    const broken = budgetHooks({ limit: () => 5, spent: () => Promise.reject(new Error("database is down")), log: (m) => logged.push(m) });
    await broken.beforeProviderRequest(request, { conversationId: 1 });
    expect(logged).toEqual(["could not read what the session spent"]);
  });

  it("marks the refusal so pi-ai does not retry it, even when the session name holds a number like 500", () => {
    // pi-ai は onPayload で投げた誤りを stopReason が error の答えにし、Pi Durable はこの判定で試し直すかを決める。
    for (const name of ["the session builder-acme-shop-1-1", "the session builder-acme-shop-500-429"]) {
      const errorMessage = budgetRefusal(name, 6.004, 5);
      expect(isRetryableAssistantError({ stopReason: "error", errorMessage } as Parameters<typeof isRetryableAssistantError>[0]), name).toBe(false);
    }
  });

  it("limits only the sessions that work on one issue's task", () => {
    expect(isDeskSession(deskSession("builder", "acme/shop", 12, 34))).toBe(true);
    expect(isDeskSession(deskSession("judge", "acme/shop", 12, 34))).toBe(true);
    expect(isDeskSession(deskSession("planner", "acme/shop", 1, 2))).toBe(true);
    expect(isDeskSession(deskSession("qa", "acme/shop", 1, 2))).toBe(true);
    for (const resident of ["builder", "judge", "pm", "triage", "triage-threads", "outer", "meta", "scorer"]) expect(isDeskSession(resident), resident).toBe(false);
  });
});
