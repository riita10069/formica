import { describe, expect, it } from "vitest";
import { estimateTokens, rateHooks, usedTokens, type CallWindow } from "../src/extensions/rate.ts";

describe("rate extension", () => {
  it("estimates a request by its body and its output limit, and counts every kind of token a reply used", () => {
    expect(estimateTokens({ messages: ["x".repeat(400)], inferenceConfig: { maxTokens: 1000 } })).toBeGreaterThan(1100);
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
