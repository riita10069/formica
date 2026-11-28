// session の workflow を一つの file に束ねる。イメージの build で流し、worker は束ねたものを読む。
// 使い方: node bundle.ts <書き出す先>
import { writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { bundleWorkflowCode } from "@temporalio/worker";

const out = process.argv[2];
if (out === undefined) {
  process.stderr.write("usage: bundle.ts <out>\n");
  process.exit(2);
}
const { code } = await bundleWorkflowCode({ workflowsPath: fileURLToPath(new URL("./workflows.ts", import.meta.url)) });
writeFileSync(out, code);
