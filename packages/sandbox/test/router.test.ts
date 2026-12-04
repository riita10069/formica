import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { getOrThrow } from "@earendil-works/pi-durable/env";
import { registerEnvConformance } from "@earendil-works/pi-durable/testing";
import { MemoryObjectStore } from "@formica/core";
import { afterEach, describe, expect, it } from "vitest";
import {
  AUDIT_COMMAND_CHARS,
  LocalDaemonProvider,
  restoreWorktree,
  SandboxRouter,
  snapshotWorktree,
  trackUse,
  commitSha,
  type ExecAudit,
  type SandboxHandle,
  type SandboxProvider,
} from "../src/index.ts";

const routers: SandboxRouter[] = [];
afterEach(async () => {
  for (const router of routers.splice(0)) await router.close(context);
});

const newRouter = (provider: SandboxProvider, now?: () => number) => {
  const router = new SandboxRouter({ provider, pool: "node", idleMs: 1000, ...(now === undefined ? {} : { now }) });
  routers.push(router);
  return router;
};

const sh = async (env: Awaited<ReturnType<SandboxRouter["heavy"]>>["env"], script: string) => {
  let out = "";
  const result = getOrThrow(await env.exec(["sh", "-c", script], { onOutput: (t) => (out += t) }, context));
  return { exitCode: result.exitCode, out };
};

describe("SandboxRouter", () => {
  it("records every command it runs in a heavy sandbox, with its directory, exit code, duration and session, and keeps the record bounded", async () => {
    const records: ExecAudit[] = [];
    const provider = new LocalDaemonProvider();
    const claim = provider.claim.bind(provider);
    provider.claim = async (key, options) => ({ ...(await claim(key, options)), claim: "formica-claim-1" });
    const router = new SandboxRouter({ provider, pool: "node", idleMs: 60_000, audit: (r) => records.push(r) });
    routers.push(router);
    const { env } = await router.heavy("builder-7");
    expect((await sh(env, "exit 3")).exitCode).toBe(3);
    getOrThrow(await env.exec(`echo ${"x".repeat(AUDIT_COMMAND_CHARS + 10)}`, { cwd: "/" }, context));
    // ファイルの読み書きは command ではないので記録しない。
    getOrThrow(await env.writeFile("a.txt", "a", context));
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({ event: "sandbox.exec", session: "builder-7", claim: "formica-claim-1", command: ["sh", "-c", "exit 3"], cwd: env.cwd, exitCode: 3 });
    expect(records[0]!.durationMs).toBeGreaterThanOrEqual(0);
    expect(Date.parse(records[0]!.at)).not.toBeNaN();
    expect(records[1]).toMatchObject({ cwd: "/", exitCode: 0 });
    expect((records[1]!.command as string).length).toBe(AUDIT_COMMAND_CHARS);
    // 記録を受け取る側が投げても、command の結果は変わらない。
    const failing = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000, audit: () => { throw new Error("log down"); } });
    routers.push(failing);
    expect((await sh((await failing.heavy("k")).env, "echo ok")).out).toBe("ok\n");
  });

  it("runs work on a stopped session's sandbox only while this pod is connected to it, before releasing it", async () => {
    const provider = new LocalDaemonProvider();
    const router = newRouter(provider);
    expect(await router.ifLive("none", () => Promise.resolve("ran"))).toBeUndefined();
    const { env } = await router.heavy("live");
    getOrThrow(await env.writeFile("work.txt", "w", context));
    expect(await router.ifLive("live", async (e) => (await sh(e, "cat work.txt")).out)).toBe("w");
    await router.release("live");
    expect(await router.ifLive("live", () => Promise.resolve("ran"))).toBeUndefined();
  });

  it("pauses a sandbox it claimed when preparing it failed, instead of leaving it running unwatched", async () => {
    let now = 0;
    const provider = new LocalDaemonProvider();
    const router = newRouter(provider, () => now);
    // rig の setup が通らない作業ツリーでは、準備が投げる。sandbox は壊れていない。
    await expect(router.heavy("prep", {}, () => Promise.reject(new Error("rig setup failed: npm ci")))).rejects.toThrow("rig setup failed");
    expect(router.load.sandboxes).toBe(1);
    now = 100_000;
    await router.sweep();
    expect(provider.isPaused("prep")).toBe(true);
  });

  it("pauses a sandbox whose claim gave up waiting for it to be ready, since its pod may still come up", async () => {
    let now = 0;
    const provider = new LocalDaemonProvider();
    const paused: string[] = [];
    provider.claim = () => Promise.reject(new Error("the sandbox was not ready within 120 s"));
    const pause = provider.pause.bind(provider);
    provider.pause = (key: string) => (paused.push(key), pause(key));
    const router = newRouter(provider, () => now);
    await expect(router.heavy("slow")).rejects.toThrow("not ready");
    expect(router.load.sandboxes).toBe(1);
    now = 100_000;
    await router.sweep();
    expect(paused).toEqual(["slow"]);
    expect(router.load.sandboxes).toBe(0);
  });

  it("keeps one light sandbox per conversation and never shares files between them", async () => {
    const router = newRouter(new LocalDaemonProvider());
    const a = router.light("conv-a");
    getOrThrow(await a.writeFile("spec.md", "A", context));
    expect(router.light("conv-a")).toBe(a);
    expect(getOrThrow(await router.light("conv-b").exists("spec.md", context))).toBe(false);
  });

  it("drops the light sandboxes of every conversation of a session when the session is released", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    const a = router.light("planner-1:1");
    const other = router.light("planner-2:1");
    await router.release("planner-1");
    expect(router.light("planner-1:1")).not.toBe(a);
    expect(router.light("planner-2:1")).toBe(other);
    // session を手放すだけのときも、軽い sandbox は手元から消える。
    router.dropLight("planner-2");
    expect(router.light("planner-2:1")).not.toBe(other);
    await router.close(context);
  });

  it("keeps work committed after the last snapshot when a paused sandbox comes back", async () => {
    const objects = new MemoryObjectStore();
    const router = newRouter(new LocalDaemonProvider());
    const { env } = await router.heavy("task-resume");
    await sh(env, "git init -q . && echo a > a.txt && git add . && git -c user.name=x -c user.email=x@x commit -qm a");
    const snapshot = await snapshotWorktree(env, objects, { workdir: env.cwd, prefix: "bundles/builder-resume" }, context);
    // snapshot のあとで、run の途中に commit した作業。
    await sh(env, "echo b > b.txt && git add . && git -c user.name=x -c user.email=x@x commit -qm b");
    expect(await restoreWorktree(env, objects, snapshot, env.cwd, context)).toBe("present");
    expect(getOrThrow(await env.readTextFile("b.txt", context))).toBe("b\n");
  });

  it("restores the worktree into a workspace that cannot be removed and already holds something, like a fresh volume", async () => {
    const router = newRouter(new LocalDaemonProvider());
    const objects = new MemoryObjectStore();
    const source = await router.heavy("task-src");
    await sh(source.env, "git init -q . && git config user.email f@x && git config user.name f && echo hi > a.txt && git add . && git commit -qm one");
    const snapshot = await snapshotWorktree(source.env, objects, { workdir: source.env.cwd, prefix: "bundles/src" }, context);
    const target = await router.heavy("task-dst");
    // 新しい volume の lost+found のような、消せない場所に残った中身。
    await sh(target.env, "mkdir -p lost+found && echo stale > stale.txt");
    expect(await restoreWorktree(target.env, objects, snapshot, target.env.cwd, context)).toBe("restored");
    expect(getOrThrow(await target.env.readTextFile("a.txt", context))).toBe("hi\n");
    expect(getOrThrow(await target.env.exists("stale.txt", context))).toBe(false);
  });

  it("restores the worktree from the git bundle into a new sandbox", async () => {
    const provider = new LocalDaemonProvider();
    const router = newRouter(provider);
    const objects = new MemoryObjectStore();
    const { env, fresh } = await router.heavy("task-1");
    expect(fresh).toBe(true);
    const workdir = env.cwd;
    expect(
      (await sh(env, "git init -q . && git config user.email f@x && git config user.name f && echo hi > a.txt && git add . && git commit -qm one")).exitCode,
    ).toBe(0);
    const snapshot = await snapshotWorktree(env, objects, { workdir, prefix: "bundles/task-1", tag: "ralph-1" }, context);
    expect(snapshot.sha).toMatch(/^[0-9a-f]{40}$/);

    // EBS ごと sandbox が消えた場合。新しい sandbox は空なので、bundle から戻す。
    await router.release("task-1");
    const again = await router.heavy("task-1");
    expect(again.fresh).toBe(true);
    expect(await restoreWorktree(again.env, objects, snapshot, again.env.cwd, context)).toBe("restored");
    expect(getOrThrow(await again.env.readTextFile("a.txt", context))).toBe("hi\n");
    expect(await restoreWorktree(again.env, objects, snapshot, again.env.cwd, context)).toBe("present");
  });

  it("turns a lost sandbox into a tool error and claims a new one on the next call", async () => {
    const inner = new LocalDaemonProvider();
    let breakNext = true;
    const flaky: SandboxProvider = {
      async claim(key, options) {
        const handle = await inner.claim(key, options);
        if (!breakNext) return handle;
        breakNext = false;
        // daemon がすぐに終わる sandbox。Pod が落ちたのと同じく、接続が切れる。
        return { ...handle, daemonCommand: () => Promise.resolve(["sh", "-c", "exit 1"]) } satisfies SandboxHandle;
      },
      pause: (key) => inner.pause(key),
      release: (key) => inner.release(key),
    };
    const router = newRouter(flaky);
    const first = await router.heavy("task-2");
    const failed = await first.env.exec(["true"], undefined, context);
    expect(failed.ok).toBe(false);
    const second = await router.heavy("task-2");
    expect(second.fresh).toBe(true);
    expect(getOrThrow(await second.env.exec(["true"], undefined, context)).exitCode).toBe(0);
  });

  it("releases a broken sandbox instead of pausing it, so the next call claims a fresh one", async () => {
    let now = 0;
    const inner = new LocalDaemonProvider();
    const released: string[] = [];
    let breakNext = true;
    const flaky: SandboxProvider = {
      async claim(key, options) {
        const handle = await inner.claim(key, options);
        if (!breakNext) return handle;
        breakNext = false;
        return { ...handle, daemonCommand: () => Promise.resolve(["sh", "-c", "exit 1"]) } satisfies SandboxHandle;
      },
      pause: (key) => inner.pause(key),
      release: (key) => (released.push(key), inner.release(key)),
    };
    const router = newRouter(flaky, () => now);
    const first = await router.heavy("task-broken");
    expect((await first.env.exec(["true"], undefined, context)).ok).toBe(false);
    now = 5000;
    await router.sweep();
    expect(released).toEqual(["task-broken"]);
    const again = await router.heavy("task-broken");
    expect(getOrThrow(await again.env.exec(["true"], undefined, context)).exitCode).toBe(0);
  });

  it("claims a replacement for a lost sandbox once, after the old one is gone, however many calls come at once", async () => {
    const inner = new LocalDaemonProvider();
    let breakNext = true;
    const order: string[] = [];
    const slow: SandboxProvider = {
      async claim(key, options) {
        order.push("claim");
        const handle = await inner.claim(key, options);
        if (!breakNext) return handle;
        breakNext = false;
        return { ...handle, daemonCommand: () => Promise.resolve(["sh", "-c", "exit 1"]) } satisfies SandboxHandle;
      },
      pause: (key) => inner.pause(key),
      async release(key) {
        order.push("release");
        await new Promise((resolve) => setTimeout(resolve, 50));
        await inner.release(key);
        order.push("released");
      },
    };
    const router = newRouter(slow);
    const first = await router.heavy("task-race");
    expect((await first.env.exec(["true"], undefined, context)).ok).toBe(false);
    const again = await Promise.all([router.heavy("task-race"), router.heavy("task-race"), router.heavy("task-race")]);
    expect(order).toEqual(["claim", "release", "released", "claim"]);
    for (const { env } of again) expect(getOrThrow(await env.exec(["true"], undefined, context)).exitCode).toBe(0);
  });

  it("leaves a sandbox alone while its Pod stops, so the next Pod reconnects to it instead of claiming a new one", async () => {
    // formica#12: deploy で builder の Pod が止まると、切れた接続で sandbox を壊れたとみなし、claim を消して件の途中の作業を捨てていた。
    const inner = new LocalDaemonProvider();
    const order: string[] = [];
    let breakNext = true;
    const provider: SandboxProvider = {
      async claim(key, options) {
        order.push("claim");
        const handle = await inner.claim(key, options);
        if (!breakNext) return handle;
        breakNext = false;
        return { ...handle, daemonCommand: () => Promise.resolve(["sh", "-c", "exit 1"]) } satisfies SandboxHandle;
      },
      pause: (key) => (order.push("pause"), inner.pause(key)),
      release: (key) => (order.push("release"), inner.release(key)),
    };
    const router = newRouter(provider);
    const { env } = await router.heavy("task-drain");
    router.drain();
    expect((await env.exec(["true"], undefined, context)).ok).toBe(false);
    await router.sweep();
    expect((await router.heavy("task-drain")).fresh).toBe(false);
    expect(order).toEqual(["claim"]);
    // 手元に無い sandbox も、止まる Pod は取らない。
    await expect(router.heavy("task-other")).rejects.toThrow(/next Pod reconnects/);
  });

  it("waits for a sandbox it is still claiming before it releases the task, so the next task with the same key gets a new one", async () => {
    const inner = new LocalDaemonProvider();
    const order: string[] = [];
    const slow: SandboxProvider = {
      async claim(key, options) {
        order.push("claim");
        await new Promise((resolve) => setTimeout(resolve, 50));
        return inner.claim(key, options);
      },
      pause: (key) => inner.pause(key),
      release: (key) => (order.push("release"), inner.release(key)),
    };
    const router = newRouter(slow);
    const claiming = router.heavy("task-late");
    await new Promise((resolve) => setTimeout(resolve, 10));
    await router.release("task-late");
    await claiming;
    expect(order).toEqual(["claim", "release"]);
    expect(router.load.sandboxes).toBe(0);
    expect((await router.heavy("task-late")).fresh).toBe(true);
  });

  it("logs why a sandbox counts as gone, so a refused exec can be told apart from a vanished pod", async () => {
    const inner = new LocalDaemonProvider();
    const logs: string[] = [];
    const refusing: SandboxProvider = {
      async claim(key, options) {
        const handle = await inner.claim(key, options);
        return { ...handle, daemonCommand: () => Promise.resolve(["sh", "-c", "echo 'exec into formica-sandbox/p failed: Unexpected server response: 403' >&2; exit 1"]) } satisfies SandboxHandle;
      },
      pause: (key) => inner.pause(key),
      release: (key) => inner.release(key),
    };
    const router = new SandboxRouter({ provider: refusing, pool: "node", idleMs: 1000, onLog: (line) => logs.push(line) });
    routers.push(router);
    const { env } = await router.heavy("task-refused");
    expect((await env.exec(["true"], undefined, context)).ok).toBe(false);
    const gone = logs.find((line) => line.startsWith("sandbox task-refused is gone"));
    expect(gone).toContain("403");
  });

  it("claims a sandbox again only after the sweep finished removing the broken one", async () => {
    let now = 0;
    const inner = new LocalDaemonProvider();
    let breakNext = true;
    const order: string[] = [];
    const slow: SandboxProvider = {
      async claim(key, options) {
        order.push("claim");
        const handle = await inner.claim(key, options);
        if (!breakNext) return handle;
        breakNext = false;
        return { ...handle, daemonCommand: () => Promise.resolve(["sh", "-c", "exit 1"]) } satisfies SandboxHandle;
      },
      pause: (key) => inner.pause(key),
      async release(key) {
        order.push("release");
        await new Promise((resolve) => setTimeout(resolve, 50));
        await inner.release(key);
        order.push("released");
      },
    };
    const router = newRouter(slow, () => now);
    const first = await router.heavy("task-swept");
    expect((await first.env.exec(["true"], undefined, context)).ok).toBe(false);
    now = 5000;
    const sweeping = router.sweep();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = router.heavy("task-swept");
    await Promise.all([sweeping, again]);
    expect(order).toEqual(["claim", "release", "released", "claim"]);
  });

  it("claims a sandbox again only after it finished pausing, so it is never paused under a new call", async () => {
    let now = 0;
    const inner = new LocalDaemonProvider();
    const order: string[] = [];
    const slow: SandboxProvider = {
      claim: async (key, options) => (order.push("claim"), inner.claim(key, options)),
      async pause(key) {
        order.push("pause");
        await new Promise((resolve) => setTimeout(resolve, 50));
        await inner.pause(key);
        order.push("paused");
      },
      release: (key) => inner.release(key),
    };
    const router = newRouter(slow, () => now);
    await router.heavy("task-pause");
    now = 5000;
    const sweeping = router.sweep();
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = router.heavy("task-pause");
    await Promise.all([sweeping, again]);
    expect(order).toEqual(["claim", "pause", "paused", "claim"]);
  });

  it("stops minding a sandbox once its session is handed over, so the old pod never pauses it under the new one", async () => {
    let now = 0;
    const provider = new LocalDaemonProvider();
    const router = newRouter(provider, () => now);
    await router.heavy("task-moved");
    // lease を失ったときは眠らせずに手放す。sweep はもうその sandbox を見ない。
    await router.detach("task-moved", false);
    now = 5000;
    expect(await router.sweep()).toEqual([]);
    expect(provider.isPaused("task-moved")).toBe(false);
    // 暇になって手放すときは、眠らせてから手放す。
    await router.heavy("task-idle");
    await router.detach("task-idle", true);
    expect(provider.isPaused("task-idle")).toBe(true);
    // ツールの呼び出しが動いている間に手放すときは、終わるまで手元に残して数え、終わったら眠らせずに外す。手放した session は
    // 別の Pod が同じ sandbox を掴んで使っているかもしれない。
    const busy = await router.heavy("task-busy");
    const running = busy.env.exec(["sleep", "0.3"], undefined, context);
    await router.detach("task-busy", true);
    expect(router.load.sandboxes).toBe(1);
    await running;
    now = 20_000;
    expect(await router.sweep()).toEqual([]);
    expect(router.load.sandboxes).toBe(0);
    expect(provider.isPaused("task-busy")).toBe(false);
    // 手放したあとに同じ Pod で開き直せば、この Pod が持ち主に戻り、sweep は使っている sandbox を外さない。
    const again = await router.heavy("task-again");
    const long = again.env.exec(["sleep", "0.3"], undefined, context);
    await router.detach("task-again", true);
    const reopened = await router.heavy("task-again");
    expect(reopened.fresh).toBe(false);
    await long;
    now = 20_500;
    await router.sweep();
    expect(getOrThrow(await reopened.env.exec(["true"], undefined, context)).exitCode).toBe(0);
  });

  it("pauses a sandbox handed over while a call was running once the call ends and nobody holds its session", async () => {
    let now = 0;
    const provider = new LocalDaemonProvider();
    let held = false;
    const router = new SandboxRouter({ provider, pool: "node", idleMs: 1000, now: () => now, reserve: () => Promise.resolve(held ? undefined : () => Promise.resolve()) });
    routers.push(router);
    const busy = await router.heavy("task-stopped");
    const running = busy.env.exec(["sleep", "0.2"], undefined, context);
    await router.detach("task-stopped", true);
    await running;
    now = 5000;
    // 誰も session を持っていなければ眠らせる。止めた session は誰も開き直さないので、眠らせなければ動き続ける。
    expect(await router.sweep()).toEqual(["task-stopped"]);
    expect(provider.isPaused("task-stopped")).toBe(true);
    // 別の Pod が持っていれば眠らせない。
    held = true;
    const other = await router.heavy("task-moved-on");
    const call = other.env.exec(["sleep", "0.2"], undefined, context);
    await router.detach("task-moved-on", true);
    await call;
    expect(await router.sweep()).toEqual([]);
    expect(provider.isPaused("task-moved-on")).toBe(false);
  });

  it("pauses heavy sandboxes nobody used for a while", async () => {
    let now = 0;
    const provider = new LocalDaemonProvider();
    const router = newRouter(provider, () => now);
    await router.heavy("task-3");
    now = 500;
    expect(await router.sweep()).toEqual([]);
    now = 5000;
    expect(await router.sweep()).toEqual(["task-3"]);
    expect(provider.isPaused("task-3")).toBe(true);
  });

  it("keeps minding an idle sandbox it failed to pause, counts it in the load, and pauses it on a later sweep", async () => {
    let now = 0;
    const provider = new LocalDaemonProvider();
    const pause = provider.pause.bind(provider);
    let refuse = true;
    provider.pause = (key) => (refuse ? Promise.reject(new Error("503 from the API server")) : pause(key));
    const router = newRouter(provider, () => now);
    await router.heavy("task-flaky");
    now = 5000;
    // 眠らせるのに失敗しても sweep は投げず、動いている sandbox を load に数え続ける。
    expect(await router.sweep()).toEqual([]);
    expect(router.load.sandboxes).toBe(1);
    refuse = false;
    expect(await router.sweep()).toEqual(["task-flaky"]);
    expect(provider.isPaused("task-flaky")).toBe(true);
    expect(router.load.sandboxes).toBe(0);
  });

  it("does not retry a failed pause on a sandbox the pod is claiming again", async () => {
    let now = 0;
    const provider = new LocalDaemonProvider();
    const pause = provider.pause.bind(provider);
    let refuse = true;
    provider.pause = (key) => (refuse ? Promise.reject(new Error("503 from the API server")) : pause(key));
    const router = new SandboxRouter({ provider, pool: "node", idleMs: 1000, now: () => now });
    routers.push(router);
    await router.heavy("task-again");
    now = 5000;
    expect(await router.sweep()).toEqual([]);
    refuse = false;
    // 準備に時間の掛かる取り直しの間に sweep が来ても、眠らせない。
    let ready!: () => void;
    const prepared = new Promise<void>((resolve) => (ready = resolve));
    const again = router.heavy("task-again", {}, () => prepared);
    await new Promise((r) => setTimeout(r, 50));
    expect(await router.sweep()).toEqual([]);
    ready();
    const { env } = await again;
    expect(provider.isPaused("task-again")).toBe(false);
    expect((await sh(env, "echo awake")).out.trim()).toBe("awake");
  });

  it("removes a broken sandbox it failed to remove before claiming the key again, instead of getting the broken one back", async () => {
    let now = 0;
    const inner = new LocalDaemonProvider();
    const released: string[] = [];
    let breakNext = true;
    let refuse = true;
    const flaky: SandboxProvider = {
      async claim(key, options) {
        const handle = await inner.claim(key, options);
        if (!breakNext) return handle;
        breakNext = false;
        return { ...handle, daemonCommand: () => Promise.resolve(["sh", "-c", "exit 1"]) } satisfies SandboxHandle;
      },
      pause: (key) => inner.pause(key),
      release: (key) => (refuse ? Promise.reject(new Error("503 from the API server")) : (released.push(key), inner.release(key))),
    };
    const router = newRouter(flaky, () => now);
    const first = await router.heavy("task-unremoved");
    expect((await first.env.exec(["true"], undefined, context)).ok).toBe(false);
    now = 5000;
    // 消すのに失敗しても sweep は投げず、次に取るときに先に消す。
    await router.sweep();
    expect(released).toEqual([]);
    refuse = false;
    const again = await router.heavy("task-unremoved");
    expect(released).toEqual(["task-unremoved"]);
    expect(getOrThrow(await again.env.exec(["true"], undefined, context)).exitCode).toBe(0);
  });

  it("keeps a broken sandbox it failed to release while claiming the key again, and removes it before the next claim", async () => {
    const inner = new LocalDaemonProvider();
    const released: string[] = [];
    let breakNext = true;
    let refuse = false;
    const flaky: SandboxProvider = {
      async claim(key, options) {
        const handle = await inner.claim(key, options);
        if (!breakNext) return handle;
        breakNext = false;
        return { ...handle, daemonCommand: () => Promise.resolve(["sh", "-c", "exit 1"]) } satisfies SandboxHandle;
      },
      pause: (key) => inner.pause(key),
      release: (key) => (refuse ? Promise.reject(new Error("503 from the API server")) : (released.push(key), inner.release(key))),
    };
    const router = newRouter(flaky);
    const first = await router.heavy("task-lost");
    expect((await first.env.exec(["true"], undefined, context)).ok).toBe(false);
    // 取り直す前に消すのが 503 で落ちても、壊れた sandbox を load に数え続ける。
    refuse = true;
    await expect(router.heavy("task-lost")).rejects.toThrow("503");
    expect(router.load.sandboxes).toBe(1);
    refuse = false;
    const again = await router.heavy("task-lost");
    expect(released).toEqual(["task-lost"]);
    expect(getOrThrow(await again.env.exec(["true"], undefined, context)).exitCode).toBe(0);
  });

  it("keeps minding a sandbox it failed to pause when claiming it again fails", async () => {
    let now = 0;
    const provider = new LocalDaemonProvider();
    const pause = provider.pause.bind(provider);
    let refuse = true;
    provider.pause = (key) => (refuse ? Promise.reject(new Error("503 from the API server")) : pause(key));
    const router = new SandboxRouter({ provider, pool: "node", idleMs: 1000, now: () => now });
    routers.push(router);
    await router.heavy("task-retry");
    now = 5000;
    expect(await router.sweep()).toEqual([]);
    // 取り直しの準備の途中に sweep が来て、そのあと準備が落ちても、眠らせ損ねた sandbox は load に数え、次の sweep で眠らせる。
    let fail!: () => void;
    const failing = new Promise<void>((_, reject) => (fail = () => reject(new Error("prepare failed"))));
    const again = router.heavy("task-retry", {}, () => failing);
    await new Promise((r) => setTimeout(r, 50));
    expect(await router.sweep()).toEqual([]);
    fail();
    await expect(again).rejects.toThrow("prepare failed");
    expect(router.load.sandboxes).toBe(1);
    refuse = false;
    expect(await router.sweep()).toEqual(["task-retry"]);
    expect(provider.isPaused("task-retry")).toBe(true);
  });

  it("pauses a sandbox it failed to pause while closing its session, after taking the session's lease", async () => {
    const provider = new LocalDaemonProvider();
    const pause = provider.pause.bind(provider);
    let refuse = true;
    provider.pause = (key) => (refuse ? Promise.reject(new Error("503 from the API server")) : pause(key));
    let held = true;
    const router = new SandboxRouter({ provider, pool: "node", idleMs: 1000, reserve: () => Promise.resolve(held ? undefined : () => Promise.resolve()) });
    routers.push(router);
    await router.heavy("task-closing");
    await router.detach("task-closing", true);
    expect(router.load.sandboxes).toBe(1);
    refuse = false;
    held = false;
    expect(await router.sweep()).toEqual(["task-closing"]);
    expect(provider.isPaused("task-closing")).toBe(true);
    // 別の Pod が session を持っていれば、その Pod に任せて手を引く。
    refuse = true;
    await router.heavy("task-taken");
    await router.detach("task-taken", true);
    held = true;
    refuse = false;
    expect(await router.sweep()).toEqual([]);
    expect(router.load.sandboxes).toBe(0);
    expect(provider.isPaused("task-taken")).toBe(false);
  });

  it("does not pause a sandbox in the middle of a long command", async () => {
    let now = 0;
    const provider = new LocalDaemonProvider();
    const router = newRouter(provider, () => now);
    const { env } = await router.heavy("task-4");
    const running = sh(env, "sleep 0.5; echo built");
    now = 5000;
    expect(await router.sweep()).toEqual([]);
    expect((await running).out).toBe("built\n");
    // 終わった時刻から数え直すので、終わった直後にも pause しない。
    expect(await router.sweep()).toEqual([]);
    now = 10_000;
    expect(await router.sweep()).toEqual(["task-4"]);
  });

  it("does not pause a sandbox while something talks to its daemon directly, as an MCP server does", async () => {
    let now = 0;
    const router = newRouter(new LocalDaemonProvider(), () => now);
    const { env } = await router.heavy("task-mcp");
    let finish: () => void = () => undefined;
    const talking = trackUse(env, () => new Promise<void>((resolve) => (finish = resolve)));
    now = 5000;
    expect(await router.sweep()).toEqual([]);
    finish();
    await talking;
    now = 10_000;
    expect(await router.sweep()).toEqual(["task-mcp"]);
  });

  it("prepares a new sandbox once, before any call can use it", async () => {
    const router = newRouter(new LocalDaemonProvider());
    let prepared = 0;
    const prepare = async (env: Awaited<ReturnType<SandboxRouter["heavy"]>>["env"]) => {
      prepared++;
      await new Promise((resolve) => setTimeout(resolve, 100));
      await sh(env, "echo restored > tree.txt");
    };
    const calls = await Promise.all([router.heavy("task-5", {}, prepare), router.heavy("task-5", {}, prepare), router.heavy("task-5", {}, prepare)]);
    expect(prepared).toBe(1);
    for (const { env } of calls) expect((await sh(env, "cat tree.txt")).out).toBe("restored\n");
  });
});

// 重い sandbox の env も、軽い sandbox と同じ conformance を通る。
registerEnvConformance(
  { describe, expect, it },
  "heavy sandbox through SandboxRouter",
  async (use) => {
    const router = newRouter(new LocalDaemonProvider());
    const { env } = await router.heavy(`conformance-${Math.random()}`);
    await use(env);
    await router.close(context);
  },
  { shell: ["sh", "-c"] },
);

describe("commitSha", () => {
  it("passes only the shape of a commit SHA, so sandbox output cannot become a key, a path or a git option", () => {
    expect(commitSha(`${"a".repeat(40)}\n`)).toBe("a".repeat(40));
    for (const bad of ["../../events/e1", "--upload-pack=x", "HEAD", "a".repeat(39)]) expect(() => commitSha(bad), bad).toThrow(/Not a commit SHA/);
  });
});
