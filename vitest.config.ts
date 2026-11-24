import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    projects: [
      { test: { name: "unit", include: ["packages/*/test/**/*.test.ts", "tools/**/*.test.ts"] } },
      {
        test: {
          name: "conformance",
          include: ["packages/*/test/**/*.conformance.ts", "packages/*/test/**/*.pg.ts"],
          globalSetup: ["packages/storage-postgres/test/postgres-setup.ts"],
          testTimeout: 60_000,
          hookTimeout: 120_000,
        },
      },
      {
        test: {
          name: "e2e",
          include: ["e2e/**/*.e2e.ts"],
          globalSetup: ["packages/storage-postgres/test/postgres-setup.ts"],
          testTimeout: 300_000,
          hookTimeout: 120_000,
        },
      },
    ],
  },
});
