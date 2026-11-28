import { gzipSync } from "node:zlib";
import { MemoryObjectStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { BedrockInvocationLogMeter, meteredCost, parsePrices } from "../src/loops/usage-meter.ts";

const prefix = "AWSLogs/000000000000/BedrockModelInvocationLogs/ap-northeast-1/";
const model = "global.anthropic.claude-opus-5-5";
const record = (role: string, at: string, modelId = model) =>
  JSON.stringify({ timestamp: at, modelId, identity: { arn: `arn:aws:sts::000000000000:assumed-role/${role}/eks-formica-pod` }, input: { inputTokenCount: 1_000_000 }, output: { outputTokenCount: 100_000 } });

describe("meteredCost", () => {
  it("counts what the runner role spent in the run's window from Bedrock's own records, at the fixed layer's prices", async () => {
    const logs = new MemoryObjectStore();
    const lines = [
      record("formica-evaluation-runner", "2026-11-24T10:10:00Z"),
      record("formica-evaluation-runner", "2026-11-24T11:05:00Z"),
      // ほかの役割と、時間の外の呼び出しは数えない。
      record("formica-builder", "2026-11-24T10:20:00Z"),
      record("formica-evaluation-runner", "2026-11-24T12:30:00Z"),
    ];
    await logs.put(`${prefix}2026/11/24/10/a.json.gz`, gzipSync(lines.slice(0, 1).concat(lines[2]!).join("\n")));
    await logs.put(`${prefix}2026/11/24/11/b.json.gz`, gzipSync(lines[1]!));
    await logs.put(`${prefix}2026/11/24/12/c.json.gz`, gzipSync(lines[3]!));
    const prices = parsePrices(JSON.stringify({ [model]: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 } }));
    const cost = await meteredCost({ logs, prefix, roleName: "formica-evaluation-runner", prices, from: Date.parse("2026-11-24T10:00:00Z"), to: Date.parse("2026-11-24T12:00:00Z") });
    // 一回あたり 3 + 1.5 ドルが二回。
    expect(cost).toBeCloseTo(9);
    // inference profile を ARN で呼んだ記録も、同じモデルの値段で数える。
    await logs.put(`${prefix}2026/11/24/11/e.json.gz`, gzipSync(record("formica-evaluation-runner", "2026-11-24T11:30:00Z", `arn:aws:bedrock:ap-northeast-1:000000000000:inference-profile/${model}`)));
    expect(await meteredCost({ logs, prefix, roleName: "formica-evaluation-runner", prices, from: Date.parse("2026-11-24T10:00:00Z"), to: Date.parse("2026-11-24T12:00:00Z") })).toBeCloseTo(13.5);
    // 値段の無いモデルを使った候補は、使ったお金を数えられないので採らない。
    await logs.put(`${prefix}2026/11/24/10/d.json.gz`, gzipSync(record("formica-evaluation-runner", "2026-11-24T10:30:00Z", "some.other-model")));
    expect(await meteredCost({ logs, prefix, roleName: "formica-evaluation-runner", prices, from: Date.parse("2026-11-24T10:00:00Z"), to: Date.parse("2026-11-24T12:00:00Z") })).toBe(Number.POSITIVE_INFINITY);
    expect(() => parsePrices(undefined)).toThrow(/prices.json/);
    // cache の値段の無い prices.json は、cache の分を数え落とすので受けない。
    expect(() => parsePrices(JSON.stringify({ [model]: { inputPerMTok: 3, outputPerMTok: 15 } }))).toThrow(/no valid price/);
  });

  it("counts the tokens read from and written to the prompt cache, which Bedrock records apart from the input", async () => {
    const logs = new MemoryObjectStore();
    const cached = JSON.stringify({
      timestamp: "2026-11-24T10:10:00Z",
      modelId: model,
      identity: { arn: "arn:aws:sts::1:assumed-role/formica-evaluation-runner/s" },
      input: { inputTokenCount: 1_000, cacheReadInputTokenCount: 1_000_000, cacheWriteInputTokenCount: 100_000 },
      output: { outputTokenCount: 0 },
    });
    await logs.put(`${prefix}2026/11/24/10/a.json.gz`, gzipSync(cached));
    const prices = parsePrices(JSON.stringify({ [model]: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 } }));
    const cost = await meteredCost({ logs, prefix, roleName: "formica-evaluation-runner", prices, from: Date.parse("2026-11-24T10:00:00Z"), to: Date.parse("2026-11-24T11:00:00Z") });
    expect(cost).toBeCloseTo(0.003 + 0.3 + 0.375);
  });

  it("cannot count, rather than counting nothing, when no record of the run has arrived", async () => {
    const logs = new MemoryObjectStore();
    const prices = parsePrices(JSON.stringify({ [model]: { inputPerMTok: 3, outputPerMTok: 15, cacheReadPerMTok: 0.3, cacheWritePerMTok: 3.75 } }));
    const meter = new BedrockInvocationLogMeter({ logs, prefix, roleName: "formica-evaluation-runner", prices, settleMs: 0, pollMs: 1, maxWaitMs: 20 });
    const window = { from: Date.parse("2026-11-24T10:00:00Z"), to: Date.parse("2026-11-24T11:00:00Z") };
    expect(await meter.cost(window)).toBeUndefined();
    await logs.put(`${prefix}2026/11/24/10/a.json.gz`, gzipSync(record("formica-evaluation-runner", "2026-11-24T10:10:00Z")));
    expect(await meter.cost(window)).toBeCloseTo(4.5);
  });
});
