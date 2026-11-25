import { defineConfig } from "vitest/config";

// 試験の sandbox のブラウザは、使われないまま一分で止める。sandbox を手放さない試験では作業ツリーが残り、既定の三十分を
// 待つと、流すたびに止まらないブラウザが積み重なる。
const env = { FORMICA_BROWSER_IDLE_MS: "60000" };

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", env, include: ["packages/*/test/**/*.test.ts", "tools/**/*.test.ts"] } },
      {
        test: {
          name: "conformance",
          env,
          include: ["packages/*/test/**/*.conformance.ts", "packages/*/test/**/*.pg.ts"],
          globalSetup: ["packages/storage-postgres/test/postgres-setup.ts"],
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "e2e",
          env,
          include: ["e2e/**/*.e2e.ts"],
          globalSetup: ["packages/storage-postgres/test/postgres-setup.ts"],
          testTimeout: 300_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
