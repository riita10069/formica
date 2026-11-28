import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { DirectoryObjectStore } from "@formica/adapters";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { browse, browserTarget } from "../src/browser-run.ts";
import { sh } from "../src/checks.ts";
import { loadRig } from "../src/roles/common.ts";
import { runDir, runPlaybookWithEvidence, runRigChecks } from "../src/rig-run.ts";

const examples = fileURLToPath(new URL("../../../fixed-layer/examples/", import.meta.url));
const previous = process.env.FORMICA_CHROMIUM;
beforeAll(() => {
  process.env.FORMICA_CHROMIUM ??= execFileSync("sh", ["-c", "command -v chromium"], { encoding: "utf8" }).trim();
});
afterAll(() => {
  if (previous === undefined) delete process.env.FORMICA_CHROMIUM;
  else process.env.FORMICA_CHROMIUM = previous;
});

describe("the example playbooks", () => {
  it("verify the example web store end to end in a sandbox, from the unit tests to a shopper's order in the browser", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    const { env } = await router.heavy(`examples-${Math.random().toString(36).slice(2)}`);
    const rig = await loadRig(new DirectoryObjectStore(examples), "acme/store-web");
    // 製品のリポジトリの雛形を sandbox の作業ツリーに置く。builder が開く作業ツリーと同じ形。
    const repo = join(examples, "benchmark/repos/store-web");
    for (const rel of readdirSync(repo, { recursive: true }) as string[]) {
      const path = join(repo, rel);
      try {
        const text = readFileSync(path, "utf8");
        await sh(env, `mkdir -p "$(dirname '${rel}')"`, context);
        const written = await env.writeFile(rel, text, context);
        expect(written.ok, rel).toBe(true);
      } catch {
        // ディレクトリは飛ばす。
      }
    }
    try {
      // 単体テストと、決済の twin につないだ結合テスト。
      expect((await runRigChecks(env, rig, context)).map((f) => `${f.name}: ${f.result.output}`)).toEqual([]);
      // API の契約と、ブラウザで検索して注文し、断られたカードでカートが残ること。
      const { failures, screenshots } = await runPlaybookWithEvidence(env, rig, context);
      expect(failures).toEqual([]);
      expect(screenshots.map((s) => s.step)).toEqual(["clerk-finds-shoes", "shopper-orders", "declined-card-keeps-the-cart"]);
      // 手作業のテストの手順書は、charter の file として sandbox に入っている。
      expect(rig.explore?.map((c) => c.name)).toEqual(["first-visit", "search-edge-cases", "checkout"]);
      expect(rig.assets?.["manual/checkout.md"]).toContain("Place order");
    } finally {
      await browse(env, { action: "close" }, browserTarget(rig), context);
      await sh(env, `for p in ${runDir(env)}/*.pid; do kill -TERM -- -$(cat $p) 2>/dev/null || kill $(cat $p) 2>/dev/null; done; true`, context);
      await router.close(context);
    }
  }, 180_000);
});
