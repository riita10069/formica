import { gzipSync } from "node:zlib";
import { MemoryObjectStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { meteredCost, parsePrices } from "../src/loops/usage-meter.ts";

const prefix = "AWSLogs/000000000000/BedrockModelInvocationLogs/ap-northeast-1/";
const model = "global.anthropic.claude-sonnet-4-5-20250929-v1:0";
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
    const prices = parsePrices(JSON.stringify({ [model]: { inputPerMTok: 3, outputPerMTok: 15 } }));
    const cost = await meteredCost({ logs, prefix, roleName: "formica-evaluation-runner", prices, from: Date.parse("2026-11-24T10:00:00Z"), to: Date.parse("2026-11-24T12:00:00Z") });
    // 一回あたり 3 + 1.5 ドルが二回。
    expect(cost).toBeCloseTo(9);
    // 値段の無いモデルを使った候補は、使ったお金を数えられないので採らない。
    await logs.put(`${prefix}2026/11/24/10/d.json.gz`, gzipSync(record("formica-evaluation-runner", "2026-11-24T10:30:00Z", "some.other-model")));
    expect(await meteredCost({ logs, prefix, roleName: "formica-evaluation-runner", prices, from: Date.parse("2026-11-24T10:00:00Z"), to: Date.parse("2026-11-24T12:00:00Z") })).toBe(Number.POSITIVE_INFINITY);
    expect(() => parsePrices(undefined)).toThrow(/prices.json/);
  });
});
