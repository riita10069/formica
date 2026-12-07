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

  it("縮めた形の IPv6 も伏せ、時刻や C++ の名前は残す", () => {
    for (const ip of ["2001:db8::1", "::1", "fe80::1ff:fe23:4567:890a", "2001:0db8:85a3:0000:0000:8a2e:0370:7334"]) expect(mask(`from ${ip} at`)).toBe("from [ip] at");
    expect(mask("from ::ffff:203.0.113.7 at")).not.toContain("203.0.113.7");
    expect(mask("[2001:db8::1]:443")).toBe("[[ip]]:443");
    expect(mask("at 10:30:00 in std::vector and cafe::bar")).toBe("at 10:30:00 in std::vector and cafe::bar");
  });

  it("名前の付いた token、API の鍵、session、Cookie の値を、乱数らしくなくても伏せる", () => {
    const masked = mask(
      'GET /cb?token=abc123&state=ok api_key=short1 "session": "s-42", sessionId=xyz, access_token: q1w2\nCookie: sid=a1; theme=dark\nSet-Cookie: auth=zzz; HttpOnly',
    );
    for (const value of ["abc123", "short1", "s-42", "xyz", "q1w2", "sid=a1", "theme=dark", "auth=zzz"]) expect(masked).not.toContain(value);
    expect(masked).toContain("state=ok");
    expect(masked).toContain("token=[redacted]");
    expect(masked).toContain("Cookie: [redacted]");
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
