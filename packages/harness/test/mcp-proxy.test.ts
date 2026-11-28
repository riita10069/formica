import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startMcpProxy, type CallerVerifier } from "../src/mcp-proxy.ts";

const port = (server: Server) => (server.address() as { port: number }).port;
let upstream: Server;
let proxy: Server;
const seen: { authorization?: string; cookie?: string; body: string }[] = [];

beforeAll(async () => {
  upstream = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (c: Buffer) => chunks.push(c));
    request.on("end", () => {
      seen.push({ authorization: request.headers.authorization, cookie: request.headers.cookie, body: Buffer.concat(chunks).toString() });
      response.writeHead(200, { "content-type": "application/json" }).end('{"jsonrpc":"2.0","id":1,"result":{}}');
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  // TokenReview の代わり。決まった token だけを、決まった ServiceAccount として認める。
  const verifier: CallerVerifier = {
    verify: (token) =>
      Promise.resolve(
        token === "pm-token" ? { username: "system:serviceaccount:formica:formica-pm" } : token === "builder-token" ? { username: "system:serviceaccount:formica:formica-builder" } : undefined,
      ),
  };
  proxy = await startMcpProxy({
    servers: [{ name: "issues", upstream: `http://127.0.0.1:${port(upstream)}/mcp`, tokenSecret: "issues-token", callers: ["system:serviceaccount:formica:formica-pm"] }],
    secrets: { get: (name) => Promise.resolve(name === "issues-token" ? "upstream-secret" : "") },
    verifier,
    port: 0,
  });
});
afterAll(() => {
  proxy.close();
  upstream.close();
});

const call = (token: string | undefined, path = "/servers/issues") =>
  fetch(`http://127.0.0.1:${port(proxy)}${path}`, {
    method: "POST",
    headers: { "content-type": "application/json", cookie: "session=1", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
    body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
  });

describe("MCP proxy", () => {
  it("binds to loopback by default", () => {
    expect((proxy.address() as { address: string }).address).toBe("127.0.0.1");
  });

  it("passes an allowed caller's request with the upstream token, never the caller's", async () => {
    const response = await call("pm-token");
    expect(response.status).toBe(200);
    expect(seen.at(-1)).toEqual({ authorization: "Bearer upstream-secret", cookie: undefined, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' });
  });

  it("refuses callers it cannot verify and callers not allowed for the server", async () => {
    const before = seen.length;
    expect((await call(undefined)).status).toBe(401);
    expect((await call("forged")).status).toBe(401);
    expect((await call("builder-token")).status).toBe(403);
    expect((await call("pm-token", "/servers/unknown")).status).toBe(404);
    expect(seen.length).toBe(before);
  });
});

describe("TokenReviewVerifier", () => {
  it("asks Kubernetes with the proxy's audience, and accepts only an authenticated token for that audience with a user", async () => {
    const { KubeConfig } = await import("@kubernetes/client-node");
    const { TokenReviewVerifier, MCP_PROXY_AUDIENCE } = await import("../src/mcp-proxy.ts");
    // Kubernetes の API の代わりに、token ごとに決まった TokenReview の答えを返す。
    const answers: Record<string, object> = {
      good: { authenticated: true, audiences: [MCP_PROXY_AUDIENCE], user: { username: "system:serviceaccount:formica:formica-builder" } },
      other: { authenticated: true, audiences: ["sts.amazonaws.com"], user: { username: "system:serviceaccount:formica:formica-builder" } },
      denied: { authenticated: false, audiences: [MCP_PROXY_AUDIENCE] },
      nobody: { authenticated: true, audiences: [MCP_PROXY_AUDIENCE] },
    };
    const asked: unknown[] = [];
    const api = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk: Buffer) => (body += chunk.toString()));
      req.on("end", () => {
        const review = JSON.parse(body) as { spec: { token: string; audiences: string[] } };
        asked.push(review.spec.audiences);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ apiVersion: "authentication.k8s.io/v1", kind: "TokenReview", status: answers[review.spec.token] ?? { authenticated: false } }));
      });
    });
    await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
    try {
      const config = new KubeConfig();
      const port = (api.address() as { port: number }).port;
      config.loadFromOptions({ clusters: [{ name: "c", server: `http://127.0.0.1:${port}`, skipTLSVerify: true }], users: [{ name: "u", token: "t" }], contexts: [{ name: "x", cluster: "c", user: "u" }], currentContext: "x" });
      const verifier = new TokenReviewVerifier(config);
      expect(await verifier.verify("good")).toEqual({ username: "system:serviceaccount:formica:formica-builder" });
      for (const token of ["other", "denied", "nobody"]) expect(await verifier.verify(token), token).toBeUndefined();
      expect(asked.every((audiences) => JSON.stringify(audiences) === JSON.stringify([MCP_PROXY_AUDIENCE]))).toBe(true);
    } finally {
      await new Promise<void>((resolve) => api.close(() => resolve()));
    }
  });
});
