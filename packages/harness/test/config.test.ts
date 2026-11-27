import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { flag, parseAgentConfig, parseRequiredStatuses, verifiedDatabaseUrl, parseProcessConfig, parseServeConfig, parseStoreLocation } from "../src/config.ts";

describe("process config", () => {
  const dir = mkdtempSync(join(tmpdir(), "config-"));
  writeFileSync(join(dir, "db"), "postgresql://formica@aurora/formica?sslmode=verify-full&sslrootcert=/etc/formica-ca/rds-ca.pem\n");
  const base = { DATABASE_URL_FILE: join(dir, "db"), FORMICA_OBJECTS: "s3://formica-objects/prod", FORMICA_FIXED: "s3://formica-fixed" };

  it("reads the extension settings the Agent declares and refuses unknown or non-positive ones", () => {
    const model = { provider: "amazon-bedrock", modelId: "m" };
    const read = (extensionSettings: unknown) => parseAgentConfig(JSON.stringify({ role: "builder", model, extensionSettings }));
    expect(read({ ralph: { maxContinues: 9 }, prune: { protectedChars: 80_000 } }).extensionSettings).toEqual({ ralph: { maxContinues: 9 }, prune: { protectedChars: 80_000 } });
    expect(() => read({ lint: { level: 1 } })).toThrow(/unknown extension: lint/);
    expect(() => read({ todo: { limit: 2 } })).toThrow(/unknown field: limit/);
    expect(() => read({ steady: { repeatLimit: 0 } })).toThrow(/must be a positive integer/);
  });

  it("reads secrets from files and binds to loopback unless told otherwise", () => {
    const config = parseProcessConfig(["worker"], base);
    expect(config.databaseUrl).toBe("postgresql://formica@aurora/formica?sslmode=verify-full&sslrootcert=/etc/formica-ca/rds-ca.pem");
    expect(config.bindHost).toBe("127.0.0.1");
    expect(config.objects).toEqual({ kind: "s3", bucket: "formica-objects", prefix: "prod" });
    // 書かなければ重い sandbox を取らない。harness の process の中で動かす local は明示したときだけ。
    expect(config.sandbox).toEqual({ kind: "none" });
    expect(config.bus).toEqual({ kind: "none" });
  });

  it("refuses a database outside the machine unless its certificate and name are verified", () => {
    expect(() => verifiedDatabaseUrl("postgresql://formica@aurora/formica?sslmode=require")).toThrow(/verify-full/);
    expect(() => verifiedDatabaseUrl("postgresql://formica@aurora/formica")).toThrow(/verify-full/);
    expect(verifiedDatabaseUrl("postgresql://postgres@/postgres?host=%2Ftmp%2Fpg")).toContain("host=");
    expect(verifiedDatabaseUrl("postgresql://postgres@127.0.0.1:5432/postgres")).toContain("127.0.0.1");
  });

  it("chooses the bus and the sandbox provider from the environment", () => {
    const config = parseProcessConfig(["worker"], {
      ...base,
      FORMICA_BUS: "eventbridge",
      FORMICA_EVENT_BUS: "formica",
      FORMICA_INBOX_QUEUE_URL: "https://sqs/inbox",
      FORMICA_SANDBOX: "agent-sandbox",
      FORMICA_SANDBOX_NAMESPACE: "formica-sandbox",
    });
    expect(config.bus).toMatchObject({ kind: "eventbridge", eventBusName: "formica" });
    expect(config.sandbox).toEqual({ kind: "agent-sandbox", namespace: "formica-sandbox" });
    // Temporal を使わない lease の動き方でも、operator が渡した同時の数を読む。KEDA は同じ数で Pod の数を割り出す。
    expect(parseProcessConfig(["worker"], { ...base, FORMICA_CAPACITY: "4" }).capacity).toBe(4);
    expect(parseProcessConfig(["worker"], { ...base, FORMICA_BUS: "nats", FORMICA_NATS_URL: "nats://nats:4222" }).bus).toEqual({ kind: "nats", servers: "nats://nats:4222", stream: "formica" });
  });

  it("reads the role's own GitHub App and every role's login", () => {
    const config = parseProcessConfig(["worker"], { ...base, FORMICA_GITHUB_LOGIN: "formica-builder[bot]", FORMICA_GITHUB_LOGINS: "builder=formica-builder[bot], judge=formica-judge[bot]" });
    expect(config.githubLogin).toBe("formica-builder[bot]");
    expect(config.githubLogins).toEqual({ builder: "formica-builder[bot]", judge: "formica-judge[bot]" });
    expect(parseProcessConfig(["worker"], base).githubLogins).toEqual({});
    expect(() => parseProcessConfig(["worker"], { ...base, FORMICA_GITHUB_LOGINS: "merger=formica[bot]" })).toThrow(/unknown entry/);
  });

  it("reads which commit statuses the mock GitHub's ruleset waits for", () => {
    expect(parseRequiredStatuses("acme/formica=formica/scorer, acme/formica=check")).toEqual({ "acme/formica": ["formica/scorer", "check"] });
    expect(() => parseRequiredStatuses("acme/formica")).toThrow(/bad entry/);
    expect(parseRequiredStatuses("*=formica-judge[bot],acme/formica=", true)).toEqual({ "*": ["formica-judge[bot]"], "acme/formica": [] });
  });

  it("refuses missing settings and unknown commands", () => {
    expect(() => parseProcessConfig(["worker"], { FORMICA_OBJECTS: "s3://x", FORMICA_FIXED: "s3://y" })).toThrow(/DATABASE_URL/);
    expect(() => parseProcessConfig(["serve-everything"], base)).toThrow(/Unknown command/);
    expect(() => parseStoreLocation("http://bucket")).toThrow(/s3:\/\/ or file:\/\//);
    expect(parseProcessConfig(["worker"], { ...base, FORMICA_SANDBOX: "local" }).sandbox).toEqual({ kind: "local" });
    expect(() => parseProcessConfig(["worker"], { ...base, FORMICA_SANDBOX: "agentsandbox" })).toThrow(/Unknown FORMICA_SANDBOX/);
  });

  it("starts mocks and the MCP proxy without any database or store settings, on loopback by default", () => {
    expect(parseServeConfig({})).toEqual({ secretsDir: "/var/run/formica/secrets", bindHost: "127.0.0.1", port: 8080 });
    expect(parseServeConfig({ FORMICA_BIND_HOST: "0.0.0.0", FORMICA_PORT: "9000" })).toMatchObject({ bindHost: "0.0.0.0", port: 9000 });
  });

  it("reads the Agent config the operator writes", () => {
    const agent = parseAgentConfig(JSON.stringify({ role: "builder", model: { provider: "amazon-bedrock", modelId: "anthropic.claude" }, extensions: ["coding", "ralph"] }));
    expect(agent.extensions).toEqual(["coding", "ralph"]);
    expect(() => parseAgentConfig(JSON.stringify({ role: "root", model: { provider: "x", modelId: "y" } }))).toThrow(/unknown role/);
    expect(parseAgentConfig(JSON.stringify({ role: "pm", model: { provider: "x", modelId: "y" }, thinkingLevel: "low" })).thinkingLevel).toBe("low");
    expect(() => parseAgentConfig(JSON.stringify({ role: "pm", model: { provider: "x", modelId: "y" }, thinkingLevel: "deep" }))).toThrow(/thinkingLevel/);
    expect(flag(["benchmark", "--out", "evaluations/x.json"], "out")).toBe("evaluations/x.json");
  });
});
