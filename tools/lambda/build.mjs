// 公開の webhook の Lambda を、Terraform の webhook_lambda_zip に渡せる一つの zip にする。
// 使い方: node tools/lambda/build.mjs <出力のディレクトリ>
// TypeScript と workspace の package を一つの lambda.mjs にまとめる。AWS の SDK は Lambda の nodejs の実行環境に入っているので含めない。
import { execFileSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "rolldown";

const root = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const out = resolve(process.argv[2] ?? join(root, "dist/webhook-lambda"));
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
await build({
  input: join(root, "packages/connectors/src/lambda.ts"),
  platform: "node",
  external: [/^@aws-sdk\//, /^node:/],
  output: { file: join(out, "lambda.mjs"), format: "esm" },
});
// handler は lambda.handler なので、zip の一番上に lambda.mjs を置く。
execFileSync("zip", ["-q", "-j", join(out, "webhook-lambda.zip"), join(out, "lambda.mjs")]);
process.stdout.write(`${join(out, "webhook-lambda.zip")}\n`);
