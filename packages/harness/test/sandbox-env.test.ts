import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { MemoryObjectStore } from "@formica/core";
import { LocalDaemonProvider, SandboxRouter, snapshotWorktree } from "@formica/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { sh } from "../src/checks.ts";
import { RequestDoc, SandboxDoc } from "../src/docs.ts";
import { createEnvFactory, seedLight } from "../src/sandbox-env.ts";

const routers: SandboxRouter[] = [];
afterEach(async () => {
  for (const r of routers.splice(0)) await r.close(context);
});

describe("createEnvFactory", () => {
  it("restores the request's base into a sandbox a child conversation claims first, reading the root's request", async () => {
    const objects = new MemoryObjectStore();
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const seed = await router.heavy(`seed-${Math.random()}`);
    await sh(seed.env, "git init -q . && echo base > app.txt && git add . && git -c user.name=x -c user.email=x@x commit -qm base", context);
    const base = await snapshotWorktree(seed.env, objects, { workdir: seed.env.cwd, prefix: "base" }, context);
    // 依頼は根の会話 1 にだけあり、子の会話 2 には何も無い。
    const request = { data: { base: { sha: base.sha, bundleKey: base.bundleKey } } };
    const read = {
      snapshot: (token: unknown, id: number) => Promise.resolve(token === RequestDoc && id === 1 ? request : undefined),
      snapshotAsOf: () => Promise.resolve(undefined),
    };
    const env = await createEnvFactory({ router, objects, sessionId: `builder-${Math.random()}`, defaultMode: "heavy", root: () => 1 as never })(
      { conversationId: 2 as never, read: read as never },
      context,
    );
    expect(getOrThrow(await env.exists("app.txt", context))).toBe(true);
  });
});

describe("createEnvFactory rig setup", () => {
  it("keeps a sandbox whose rig setup fails, so an issue that adds the first Makefile can still write it", async () => {
    const objects = new MemoryObjectStore();
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const seed = await router.heavy(`seed-${Math.random()}`);
    await sh(seed.env, "git init -q . && echo base > app.txt && git add . && git -c user.name=x -c user.email=x@x commit -qm base", context);
    const base = await snapshotWorktree(seed.env, objects, { workdir: seed.env.cwd, prefix: "base" }, context);
    const rig = { name: "app", pool: "node", setup: ["make deps", "echo never > second.txt"], checks: [], probes: [] };
    const request = { data: { base: { sha: base.sha, bundleKey: base.bundleKey }, rig } };
    const read = { snapshot: (token: unknown) => Promise.resolve(token === RequestDoc ? request : undefined), snapshotAsOf: () => Promise.resolve(undefined) };
    const logged: string[] = [];
    const env = await createEnvFactory({ router, objects, sessionId: `builder-${Math.random()}`, defaultMode: "heavy", log: (m) => logged.push(m) })({ conversationId: 1 as never, read: read as never }, context);
    expect(getOrThrow(await env.writeFile("Makefile", new TextEncoder().encode("deps:\n\ttrue\n"), context))).toBeUndefined();
    expect(getOrThrow(await env.exists("second.txt", context))).toBe(false);
    expect(logged.join("\n")).toContain("rig setup failed: make deps");
    expect((await sh(env, "cat .git/formica-rig-setup.log", context)).output).toContain("No rule to make target");
  });
});

describe("createEnvFactory routing", () => {
  it("gives each conversation the light or heavy sandbox its SandboxDoc names, each holding the request's base", async () => {
    const objects = new MemoryObjectStore();
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const seed = await router.heavy(`seed-${Math.random()}`);
    await sh(seed.env, "git init -q . && echo base > app.txt && git add . && git -c user.name=x -c user.email=x@x commit -qm base", context);
    const base = await snapshotWorktree(seed.env, objects, { workdir: seed.env.cwd, prefix: "base" }, context);
    const request = { data: { base: { sha: base.sha, bundleKey: base.bundleKey } } };
    // 会話 1 は軽い sandbox、会話 2 は重い sandbox を名指す。provision は会話の SandboxDoc の mode を書き換えて重い方へ移す。
    const modes = new Map<number, "light" | "heavy">([[1, "light"], [2, "heavy"]]);
    const read = {
      snapshot: (token: unknown, id: number) => Promise.resolve(token === RequestDoc ? request : token === SandboxDoc ? { mode: modes.get(id) } : undefined),
      snapshotAsOf: () => Promise.resolve(undefined),
    };
    const factory = createEnvFactory({ router, objects, sessionId: `builder-${Math.random()}`, defaultMode: "heavy" });
    const light = await factory({ conversationId: 1 as never, read: read as never }, context);
    const heavy = await factory({ conversationId: 2 as never, read: read as never }, context);
    for (const env of [light, heavy]) expect(getOrThrow(await env.readTextFile("app.txt", context))).toBe("base\n");
    // 軽い sandbox には git が無く、重い sandbox には作業ツリーの git がある。
    expect((await sh(heavy, "git rev-parse HEAD", context)).output.trim()).toBe(base.sha);
    // 会話 1 を重い sandbox に移すと、同じ factory が重い方を返す。
    await sh(heavy, "echo shared > heavy.txt", context);
    modes.set(1, "heavy");
    const moved = await factory({ conversationId: 1 as never, read: read as never }, context);
    expect(getOrThrow(await moved.readTextFile("heavy.txt", context))).toBe("shared\n");
    expect(getOrThrow(await light.exists("heavy.txt", context))).toBe(false);
  });
});

describe("seedLight", () => {
  it("skips a submodule and puts a marker for a file too large for the light sandbox, instead of failing every call", async () => {
    const objects = new MemoryObjectStore();
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const seed = await router.heavy(`seed-${Math.random()}`);
    // submodule の項目は commit を指すだけで、その中身は bundle に無い。
    await sh(
      seed.env,
      "git init -q . && echo small > app.txt && head -c 4096 /dev/zero > big.bin && git add . && git update-index --add --cacheinfo 160000,0123456789abcdef0123456789abcdef01234567,vendor/lib && git -c user.name=x -c user.email=x@x commit -qm base",
      context,
    );
    const base = await snapshotWorktree(seed.env, objects, { workdir: seed.env.cwd, prefix: "base" }, context);
    const light = router.light(`light-${Math.random()}`);
    expect(await seedLight(light, objects, base, context, 1024)).toBe(2);
    expect(getOrThrow(await light.readTextFile("app.txt", context))).toBe("small\n");
    expect(getOrThrow(await light.readTextFile("big.bin", context))).toContain("too large for the light sandbox");
    expect(getOrThrow(await light.exists("vendor/lib", context))).toBe(false);
  });
});
