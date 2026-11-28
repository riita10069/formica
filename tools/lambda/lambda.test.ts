import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, existsSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const root = fileURLToPath(new URL("../../", import.meta.url));

describe("the public webhook Lambda package", () => {
  it("bundles the handler into one file that imports only the AWS SDK the Lambda runtime provides", async () => {
    const out = mkdtempSync(join(tmpdir(), "lambda-"));
    execFileSync(process.execPath, [join(root, "tools/lambda/build.mjs"), out]);
    expect(existsSync(join(out, "webhook-lambda.zip"))).toBe(true);
    const code = readFileSync(join(out, "lambda.mjs"), "utf8");
    const imported = [...code.matchAll(/^import\s[^;]*?from\s+"([^"]+)"/gm)].map((m) => m[1]!);
    expect(imported.filter((name) => !name.startsWith("@aws-sdk/") && !name.startsWith("node:"))).toEqual([]);
    // AWS の SDK が見える場所に置けば、handler を読み込める。
    const near = join(root, "packages/connectors", `.lambda-${Date.now()}.mjs`);
    copyFileSync(join(out, "lambda.mjs"), near);
    try {
      const mod = (await import(near)) as { handler?: unknown };
      expect(typeof mod.handler).toBe("function");
    } finally {
      execFileSync("rm", ["-f", near]);
    }
  }, 60_000);
});
