import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signGitHub } from "../src/index.ts";

const KEY = "k".repeat(43);

describe("public webhook Lambda", () => {
  const published: unknown[] = [];
  let refuse = false;
  beforeEach(() => {
    process.env.FORMICA_EVENT_BUS = "formica";
    process.env.FORMICA_OBJECTS_BUCKET = "objects";
    process.env.FORMICA_WEBHOOK_SECRET_ID = "formica/webhooks";
    process.env.FORMICA_DROP_TYPES = "github.pull_request.synchronize";
    // AWS は呼ばない。SDK の client の send を偽物にする。
    vi.spyOn(EventBridgeClient.prototype, "send").mockImplementation((command: { input?: unknown }) => {
      published.push(command.input);
      return Promise.resolve(refuse ? { FailedEntryCount: 1, Entries: [{ ErrorCode: "InternalFailure" }] } : { FailedEntryCount: 0 }) as never;
    });
    vi.spyOn(S3Client.prototype, "send").mockImplementation(() => Promise.resolve({}) as never);
    vi.spyOn(SecretsManagerClient.prototype, "send").mockImplementation((command: { input?: unknown }) =>
      Promise.resolve((command.input as { SecretId?: string } | undefined)?.SecretId === "formica/webhooks" ? { SecretString: JSON.stringify({ github: "whsec", sentry: "sentry-secret", "url-key": KEY }) } : {}) as never,
    );
  });

  it("lets a request through the authorizer only with the URL key, and refuses everything when no key is stored", async () => {
    vi.resetModules();
    const { handler } = await import("../src/lambda.ts");
    const ask = (key?: string) => handler({ type: "REQUEST", routeArn: "arn:aws:execute-api:x", ...(key === undefined ? {} : { queryStringParameters: { key } }) });
    expect(await ask(KEY)).toEqual({ isAuthorized: true });
    expect(await ask(`${KEY}x`)).toEqual({ isAuthorized: false });
    expect(await ask()).toEqual({ isAuthorized: false });
    vi.restoreAllMocks();
    vi.spyOn(SecretsManagerClient.prototype, "send").mockImplementation(() => Promise.resolve({ SecretString: JSON.stringify({ github: "whsec" }) }) as never);
    vi.resetModules();
    const fresh = await import("../src/lambda.ts");
    expect(await fresh.handler({ type: "REQUEST", routeArn: "arn:aws:execute-api:x", queryStringParameters: { key: "" } })).toEqual({ isAuthorized: false });
    expect(await fresh.handler({ type: "REQUEST", routeArn: "arn:aws:execute-api:x", queryStringParameters: { key: "anything" } })).toEqual({ isAuthorized: false });
  });
  afterEach(() => vi.restoreAllMocks());

  it("drops unsigned deliveries before the bus and publishes signed ones", async () => {
    const { handler } = await import("../src/lambda.ts");
    const body = JSON.stringify({ action: "opened", sender: { login: "alice" }, issue: { number: 1, title: "t", body: "b" }, repository: { full_name: "acme/shop" } });
    const headers = { "X-GitHub-Event": "issues", "X-GitHub-Delivery": "d1" };
    expect((await handler({ rawPath: "/webhooks/github", headers, body })).statusCode).toBe(401);
    expect(published).toEqual([]);
    const signed = await handler({ rawPath: "/webhooks/github", headers: { ...headers, "X-Hub-Signature-256": signGitHub("whsec", body) }, body: Buffer.from(body).toString("base64"), isBase64Encoded: true });
    expect(signed.statusCode).toBe(202);
    expect(published).toHaveLength(1);
  });

  it("reads the secret again after Secrets Manager failed once, instead of refusing every later delivery", async () => {
    vi.restoreAllMocks();
    let fail = true;
    vi.spyOn(EventBridgeClient.prototype, "send").mockImplementation(() => Promise.resolve({ FailedEntryCount: 0 }) as never);
    vi.spyOn(S3Client.prototype, "send").mockImplementation(() => Promise.resolve({}) as never);
    vi.spyOn(SecretsManagerClient.prototype, "send").mockImplementation(() => {
      if (fail) return Promise.reject(new Error("throttled")) as never;
      return Promise.resolve({ SecretString: JSON.stringify({ github: "whsec", sentry: "sentry-secret" }) }) as never;
    });
    vi.resetModules();
    const { handler } = await import("../src/lambda.ts");
    const body = JSON.stringify({ action: "opened", sender: { login: "alice" }, issue: { number: 5, title: "t", user: { login: "alice" } }, repository: { full_name: "acme/shop" } });
    const send = (delivery: string) => handler({ rawPath: "/webhooks/github", headers: { "X-GitHub-Event": "issues", "X-GitHub-Delivery": delivery, "X-Hub-Signature-256": signGitHub("whsec", body) }, body });
    expect((await send("e1")).statusCode).toBe(401);
    fail = false;
    expect((await send("e2")).statusCode).toBe(202);
  });

  it("thins events like the cluster's connector and fails when EventBridge refuses an entry", async () => {
    const { handler } = await import("../src/lambda.ts");
    published.length = 0;
    const send = (name: string, delivery: string, payload: object) => {
      const body = JSON.stringify(payload);
      return handler({ rawPath: "/webhooks/github", headers: { "X-GitHub-Event": name, "X-GitHub-Delivery": delivery, "X-Hub-Signature-256": signGitHub("whsec", body) }, body });
    };
    const sync = await send("pull_request", "d2", { action: "synchronize", sender: { login: "alice" }, pull_request: { number: 3, head: { sha: "abc" } }, repository: { full_name: "acme/shop" } });
    expect(sync.body).toBe("dropped");
    expect(published).toEqual([]);
    refuse = true;
    try {
      await expect(send("issues", "d3", { action: "opened", sender: { login: "alice" }, issue: { number: 2, title: "t", user: { login: "alice" } }, repository: { full_name: "acme/shop" } })).rejects.toThrow(/refused/);
    } finally {
      refuse = false;
    }
  });
});
