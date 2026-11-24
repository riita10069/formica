import { EventBridgeClient } from "@aws-sdk/client-eventbridge";
import { S3Client } from "@aws-sdk/client-s3";
import { SecretsManagerClient } from "@aws-sdk/client-secrets-manager";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signGitHub } from "../src/index.ts";

describe("public webhook Lambda", () => {
  const published: unknown[] = [];
  beforeEach(() => {
    process.env.FORMICA_EVENT_BUS = "formica";
    process.env.FORMICA_OBJECTS_BUCKET = "objects";
    process.env.FORMICA_WEBHOOK_SECRET_ID = "formica/webhooks";
    // AWS は呼ばない。SDK の client の send を偽物にする。
    vi.spyOn(EventBridgeClient.prototype, "send").mockImplementation((command: { input?: unknown }) => {
      published.push(command.input);
      return Promise.resolve({ FailedEntryCount: 0 }) as never;
    });
    vi.spyOn(S3Client.prototype, "send").mockImplementation(() => Promise.resolve({}) as never);
    vi.spyOn(SecretsManagerClient.prototype, "send").mockImplementation((command: { input?: unknown }) =>
      Promise.resolve((command.input as { SecretId?: string } | undefined)?.SecretId === "formica/webhooks" ? { SecretString: JSON.stringify({ github: "whsec", sentry: "sentry-secret" }) } : {}) as never,
    );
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
});
