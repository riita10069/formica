import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { MemoryObjectStore } from "@formica/core";
import { JustBashEnv, LocalDaemonProvider, SandboxRouter, snapshotWorktree } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { sh } from "../src/checks.ts";
import { seedLight } from "../src/sandbox-env.ts";

describe("seedLight", () => {
  it("puts the files of the base commit into the light sandbox without running anything from the repository", async () => {
    const objects = new MemoryObjectStore();
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    try {
      const { env } = await router.heavy("seed");
      await sh(
        env,
        "git init -q . && mkdir -p src .git/hooks && printf 'exit 1' > .git/hooks/post-checkout && echo 'export const a = 1;' > src/a.ts && echo readme > README.md && git add . && git -c user.name=x -c user.email=x@x commit -qm base",
        context,
      );
      const snapshot = await snapshotWorktree(env, objects, { workdir: env.cwd, prefix: "base" }, context);
      const light = new JustBashEnv();
      expect(await seedLight(light, objects, snapshot, context)).toBe(2);
      expect(getOrThrow(await light.readTextFile("src/a.ts", context))).toBe("export const a = 1;\n");
      expect(getOrThrow(await light.exists(".git", context))).toBe(false);
    } finally {
      await router.close(context);
    }
  });
});
