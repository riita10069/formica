import { defineConfig } from "vitest/config";

// 試験の sandbox のブラウザは、使われないまま一分で止める。sandbox を手放さない試験では作業ツリーが残り、既定の三十分を
// 待つと、流すたびに止まらないブラウザが積み重なる。
const env = { FORMICA_BROWSER_IDLE_MS: "60000" };

export default defineConfig({
  test: {
    // 試験の多くが Chromium、git の置き場、PostgreSQL、子の process を起こす。CPU の数だけ並べると手元の memory を超え、
    // 待たされた試験が時間切れで落ちるので、同時に流すのは六つまでにする。
    maxWorkers: 6,
    projects: [
      // 単体の試験にも、git や mock の GitHub や sandbox の process を起こすものがある。一つなら一秒もかからないが、make check で
      // 並んで流れると既定の五秒を越えて落ちるので、上限を三十秒にする。止まった試験はそれでも落ちる。
      { test: { name: "unit", env, testTimeout: 30_000, include: ["packages/*/test/**/*.test.ts", "tools/**/*.test.ts"] } },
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
