import { createVerify, generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { appJwt, gitHubAppToken } from "../src/github-app.ts";

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });

/** App の API の偽物。呼ばれた道と、渡された JWT を書き残す。 */
function github(installations: { id: number }[], expiresInMs: number, now: () => number) {
  const calls: { method: string; path: string; jwt: string; body?: unknown }[] = [];
  let issued = 0;
  const fetcher = (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    const jwt = String((init?.headers as Record<string, string>).authorization).replace(/^Bearer /, "");
    calls.push({ method: init?.method ?? "GET", path, jwt, ...(typeof init?.body === "string" ? { body: JSON.parse(init.body) as unknown } : {}) });
    const body = path === "/app/installations" ? installations : { token: `t${++issued}`, expires_at: new Date(now() + expiresInMs).toISOString() };
    return Promise.resolve(new Response(JSON.stringify(body), { status: path.endsWith("access_tokens") ? 201 : 200 }));
  };
  return { calls, fetcher: fetcher as unknown as typeof fetch };
}

describe("GitHub App tokens", () => {
  it("signs a JWT GitHub accepts: RS256, issued a minute back for clock skew, ten minutes at most", () => {
    const jwt = appJwt("12345", privateKey, 1_000_000_000_000);
    const [head, body, signature] = jwt.split(".");
    expect(JSON.parse(Buffer.from(head!, "base64url").toString())).toEqual({ alg: "RS256", typ: "JWT" });
    const claims = JSON.parse(Buffer.from(body!, "base64url").toString()) as { iat: number; exp: number; iss: string };
    expect(claims.iss).toBe("12345");
    expect(claims.iat).toBe(1_000_000_000 - 60);
    expect(claims.exp - claims.iat).toBeLessThanOrEqual(600);
    const verifier = createVerify("RSA-SHA256");
    verifier.update(`${head}.${body}`);
    expect(verifier.verify(publicKey, Buffer.from(signature!, "base64url"))).toBe(true);
  });

  it("finds the only installation, reuses its token, and fetches a new one five minutes before it expires", async () => {
    let clock = 0;
    const mock = github([{ id: 77 }], 60 * 60_000, () => clock);
    const token = gitHubAppToken({ apiUrl: "https://api.github.test", appId: "1", privateKey, fetch: mock.fetcher, now: () => clock });
    expect(await Promise.all([token(), token()])).toEqual(["t1", "t1"]);
    expect(mock.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /app/installations", "POST /app/installations/77/access_tokens"]);
    clock = 54 * 60_000;
    expect(await token()).toBe("t1");
    clock = 56 * 60_000;
    expect(await token()).toBe("t2");
  });

  it("refuses to guess when the App is installed in more than one place and no installation id is set", async () => {
    const mock = github([{ id: 1 }, { id: 2 }], 60 * 60_000, () => 0);
    await expect(gitHubAppToken({ apiUrl: "https://api.github.test", appId: "1", privateKey, fetch: mock.fetcher })()).rejects.toThrow(/2 installations/);
    const chosen = gitHubAppToken({ apiUrl: "https://api.github.test", appId: "1", privateKey, installationId: "2", fetch: mock.fetcher });
    expect(await chosen()).toBe("t1");
  });

  it("asks for a token that reaches only the named repositories, even when the App is installed on every repository", async () => {
    const mock = github([{ id: 9 }], 60 * 60_000, () => 0);
    await gitHubAppToken({ apiUrl: "https://api.github.test", appId: "1", privateKey, repositories: ["slidev-spot"], fetch: mock.fetcher })();
    expect(mock.calls.at(-1)).toMatchObject({ path: "/app/installations/9/access_tokens", body: { repositories: ["slidev-spot"] } });
    await gitHubAppToken({ apiUrl: "https://api.github.test", appId: "1", privateKey, fetch: mock.fetcher })();
    expect(mock.calls.at(-1)?.body).toBeUndefined();
  });
});
