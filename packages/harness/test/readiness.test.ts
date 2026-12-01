import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { healthzOf, markReady, unanswered, waitForDependencies } from "../src/readiness.ts";
import { currentSession, inSession, issueOfSession, sessionGitRemote, sessionHeaders } from "../src/session-scope.ts";

const answering = (statuses: Record<string, number | Error>) =>
  ((input: string | URL | Request) => {
    const status = statuses[(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)];
    if (status === undefined || status instanceof Error) return Promise.reject(status ?? new Error("connection refused"));
    return Promise.resolve(new Response("x", { status }));
  }) as typeof fetch;

describe("readiness", () => {
  it("asks each proxy's /healthz on its origin", () => {
    expect(healthzOf("http://formica-credentials.formica.svc:8080/github")).toBe("http://formica-credentials.formica.svc:8080/healthz");
    expect(healthzOf("http://formica-mcp-proxy:8080/servers/sentry")).toBe("http://formica-mcp-proxy:8080/healthz");
  });

  it("names the first proxy that does not answer, and accepts what each proxy counts as an answer", async () => {
    const deps = [
      { name: "the credential proxy", url: "http://c/healthz" },
      { name: "the MCP proxy", url: "http://m/healthz", accept: (s: number) => s < 500 },
    ];
    expect(await unanswered(deps, answering({ "http://c/healthz": 200, "http://m/healthz": 404 }))).toBeUndefined();
    expect(await unanswered(deps, answering({ "http://c/healthz": 503, "http://m/healthz": 404 }))).toBe("the credential proxy answered 503");
    expect(await unanswered(deps, answering({ "http://c/healthz": 200 }))).toMatch(/^the MCP proxy did not answer/);
  });

  it("waits until every proxy answers before it lets sessions open, and stops waiting when stopped", async () => {
    let up = false;
    const call = ((input: string | URL | Request) => (up ? Promise.resolve(new Response("ok")) : Promise.reject(new Error((typeof input === "string" ? input : input instanceof URL ? input.href : input.url))))) as typeof fetch;
    setTimeout(() => (up = true), 30);
    await waitForDependencies([{ name: "p", url: "http://p/healthz" }], { fetch: call, intervalMs: 5 });
    const stop = new AbortController();
    up = false;
    setTimeout(() => stop.abort(), 20);
    await expect(waitForDependencies([{ name: "p", url: "http://p/healthz" }], { fetch: call, intervalMs: 5, signal: stop.signal })).rejects.toThrow(/stopped/);
  });

  it("keeps the readiness mark only while the proxies answer", () => {
    const file = join(mkdtempSync(join(tmpdir(), "formica-ready-")), "ready");
    markReady(file, true);
    expect(existsSync(file)).toBe(true);
    markReady(file, false);
    expect(existsSync(file)).toBe(false);
  });
});

describe("the session scope", () => {
  it("tells the credential proxy which session a request belongs to, and nothing outside a session", async () => {
    expect(sessionHeaders()).toEqual({});
    await inSession("builder-acme-web-7-3", async () => {
      await Promise.resolve();
      expect(currentSession()).toBe("builder-acme-web-7-3");
      expect(sessionHeaders()).toEqual({ "x-formica-session": "builder-acme-web-7-3", "x-formica-issue": "7" });
    });
    expect(issueOfSession("pm")).toBeUndefined();
  });

  it("puts the session in git's path, since git cannot send the header", () => {
    const git = sessionGitRemote({ baseUrl: "http://formica-credentials.formica.svc:8080/git", token: () => Promise.resolve("t") });
    expect(git.baseUrl).toBe("http://formica-credentials.formica.svc:8080/git");
    inSession("builder", () => expect(git.baseUrl).toBe("http://formica-credentials.formica.svc:8080/s/builder/git"));
    // proxy に渡せない形の名前は入れない。
    inSession("a/b", () => expect(git.baseUrl).toBe("http://formica-credentials.formica.svc:8080/git"));
  });
});
