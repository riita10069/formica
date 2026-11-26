import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { FileSecretSource, isStopped, MemoryBus, MemoryObjectStore, parseFixedLayerRules, PrefixedObjectStore } from "../src/index.ts";
import { exampleRules } from "./rules.ts";

describe("MemoryObjectStore", () => {
  it("putIfAbsent never overwrites, so holdout can only grow", async () => {
    const store = new MemoryObjectStore();
    expect(await store.putIfAbsent("holdout/a.feature", "first")).toBe(true);
    expect(await store.putIfAbsent("holdout/a.feature", "second")).toBe(false);
    expect(new TextDecoder().decode(await store.get("holdout/a.feature"))).toBe("first");
    expect(await store.list("holdout/")).toEqual(["holdout/a.feature"]);
  });
});

describe("MemoryBus", () => {
  it("redelivers what was not acked and keeps everything in the archive", async () => {
    const bus = new MemoryBus();
    const event = {
      id: "github:1",
      source: "github" as const,
      type: "github.issues.opened",
      occurredAt: "2026-11-24T00:00:00Z",
      actor: { kind: "person" as const, github: "alice" },
      refs: {},
    };
    await bus.publish(event);
    const [first] = await bus.receive(10, 10);
    await first!.retry();
    const [again] = await bus.receive(10, 10);
    expect(again!.event.id).toBe("github:1");
    await again!.ack();
    expect(await bus.receive(10, 10)).toEqual([]);
    const replayed = [];
    for await (const e of bus.replay({ from: "2026-01-01", to: "2027-01-01" })) replayed.push(e.id);
    expect(replayed).toEqual(["github:1"]);
  });
});

describe("fixed layer rules", () => {
  it("rejects a judge threshold outside (0, 1]", () => {
    expect(() => parseFixedLayerRules(JSON.stringify({ ...exampleRules, judge: { threshold: 0 } }))).toThrow();
  });

  it("stops a loop when either its own switch or the global switch is on", () => {
    const rules = parseFixedLayerRules(JSON.stringify(exampleRules));
    expect(isStopped(rules, "inner")).toBe(false);
    expect(isStopped({ ...rules, stop: { ...rules.stop, all: true } }, "inner")).toBe(true);
    expect(isStopped({ ...rules, stop: { ...rules.stop, outer: true } }, "outer")).toBe(true);
  });

  it("cannot be switched back on by code in the same process that read them", () => {
    const rules = parseFixedLayerRules(JSON.stringify({ ...exampleRules, stop: { ...exampleRules.stop, inner: true } }));
    expect(() => {
      (rules.stop as { inner: boolean }).inner = false;
    }).toThrow(TypeError);
    expect(isStopped(rules, "inner")).toBe(true);
  });
});

describe("FileSecretSource", () => {
  it("reads only plain names inside its directory", async () => {
    const dir = mkdtempSync(join(tmpdir(), "formica-secrets-"));
    writeFileSync(join(dir, "github-token"), "t0ken\n");
    const secrets = new FileSecretSource(dir);
    expect(await secrets.get("github-token")).toBe("t0ken");
    await expect(secrets.get("../etc/passwd")).rejects.toThrow();
  });
});

describe("PrefixedObjectStore", () => {
  it("keeps one evaluation's objects under its prefix and never lets a key climb out", async () => {
    const inner = new MemoryObjectStore();
    const run = new PrefixedObjectStore(inner, "evaluations/runs/7/");
    await run.put("holdout/tasks/a.feature", "Feature: a");
    expect(await inner.list("")).toEqual(["evaluations/runs/7/holdout/tasks/a.feature"]);
    expect(await run.list("holdout/")).toEqual(["holdout/tasks/a.feature"]);
    expect(await run.putIfAbsent("holdout/tasks/a.feature", "again")).toBe(false);
    expect(() => run.get("../8/secret")).toThrow(/Refusing/);
    expect(() => run.get("/etc/passwd")).toThrow(/Refusing/);
  });

  it("removes only keys under its prefix, so a finished run can be cleared without touching others", async () => {
    const inner = new MemoryObjectStore();
    const run = new PrefixedObjectStore(inner, "evaluations/runs/7/");
    await run.put("bundles/a.bundle", "x");
    await inner.put("evaluations/runs/8/bundles/b.bundle", "y");
    for (const key of await run.list("")) await run.remove(key);
    expect(await inner.list("evaluations/runs/")).toEqual(["evaluations/runs/8/bundles/b.bundle"]);
  });
});

describe("looksLikeSecret", () => {
  it("finds tokens, keys and passwords, and leaves ordinary lessons alone", async () => {
    const { looksLikeSecret } = await import("../src/index.ts");
    for (const secret of ["AKIAABCDEFGHIJKLMNOP", "ghp_abcdefghijklmnopqrstuvwxyz", "xoxb-1234567890-abc", "-----BEGIN RSA PRIVATE KEY-----", "password: hunter2hunter2"]) expect(looksLikeSecret(secret), secret).toBe(true);
    for (const lesson of ["Run the tests with CI=1", "cli.js reads products.json from the working directory", "use pnpm, not npm"]) expect(looksLikeSecret(lesson), lesson).toBe(false);
    // commit の SHA と sha256 の digest は秘密ではない。base64 に見える長い並びは、これまでどおり秘密とみなす。
    expect(looksLikeSecret("git checkout 8ce18fa018b6e421e31f3c953ecafc6bba87c93e")).toBe(false);
    expect(looksLikeSecret(`sha256 ${"ab12".repeat(16)}`)).toBe(false);
    expect(looksLikeSecret("key wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY01")).toBe(true);
    // 16 進で始まり / や + を含む鍵も、並び全体が 16 進でなければ秘密とみなす。
    expect(looksLikeSecret("secret 1d4F/K7MDENG+bPxRfiCYzXAMPLEKEYwJalrXUtn")).toBe(true);
    // commit や blob の URL と、深いファイルのパスは秘密ではない。
    for (const path of [
      "https://github.com/riita10069/formica/commit/8ce18fa018b6e421e31f3c953ecafc6bba87c93e",
      "https://github.com/acme/shop/blob/8ce18fa018b6e421e31f3c953ecafc6bba87c93e/src/app.ts",
      "src/main/java/com/acme/shop/checkout/CartService.java",
      "./internal/controller/agentcontroller/reconcile/deployment_test.go",
      "src/main/java/com/acme/shop/OAuth2LoginHandler.java",
      "packages/aws/src/main/kotlin/S3UploadService.kt",
      "https://github.com/Acme/Shop2Web/blob/main/src/components/Header.tsx",
      "https://github.com/Acme/WebApp/commit/8ce18fa018b6e421e31f3c953ecafc6bba87c93e",
      "https://github.com/Microsoft/TypeScript/pull/123/commits/8ce18fa018b6e421e31f3c953ecafc6bba87c93e",
    ]) expect(looksLikeSecret(path), path).toBe(false);
  });
});
