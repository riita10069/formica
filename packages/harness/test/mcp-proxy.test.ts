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
