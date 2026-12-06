import { describe, expect, it } from "vitest";
import { mask, queryRefusal } from "../src/observe.ts";
import { sweptIncident } from "../src/roles/triage.ts";

describe("本番を読む道具", () => {
  it("モデルに渡す前に、個人情報と秘密に見える値を伏せる", () => {
    const masked = mask("user alice@example.com from 203.0.113.7 called +81 90-1234-5678 with Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.abc and AKIAIOSFODNN7EXAMPL0 at 2026-12-06T10:00:00Z took 1234 ms");
    expect(masked).not.toContain("alice@example.com");
    expect(masked).not.toContain("203.0.113.7");
    expect(masked).not.toContain("90-1234-5678");
    expect(masked).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(masked).toContain("[email]");
    expect(masked).toContain("2026-12-06T10:00:00Z");
    expect(masked).toContain("1234 ms");
  });

  it("Logs Insights の query は、自分で log group を名指せない", () => {
    expect(queryRefusal("fields @timestamp, @message | filter @message like /ERROR/ | limit 20")).toBeUndefined();
    expect(queryRefusal("SOURCE '/aws/other' | fields @message")).toContain("SOURCE");
    expect(queryRefusal("x".repeat(2001))).toContain("2000");
  });

  it("見回りで拾える障害の鍵だけを、消えたかどうか見る", () => {
    expect(sweptIncident("ci:acme/shop@main", "acme/shop")).toBe(true);
    expect(sweptIncident("github-dependabot:acme/shop#3", "acme/shop")).toBe(true);
    expect(sweptIncident("dependabot-pr:acme/shop#9", "acme/shop")).toBe(true);
    expect(sweptIncident("alarm:api-5xx", "acme/shop")).toBe(false);
    expect(sweptIncident("ci:acme/web@main", "acme/shop")).toBe(false);
  });
});
