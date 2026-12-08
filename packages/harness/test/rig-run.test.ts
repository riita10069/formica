import { createServer, type AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { parseRigManifest, type RigManifest } from "@formica/core";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { sh } from "../src/checks.ts";
import { ensureProduct, launchProduct, runDir, runPlaybook, runProbe, runRigChecks, startProduct, verifyRig } from "../src/rig-run.ts";

const routers: SandboxRouter[] = [];
afterEach(async () => {
  for (const r of routers.splice(0)) await r.close(context);
});

// 製品は小さな HTTP の API で、周りの部品の DB の代わりに、起動した回数を数えるだけの process を置く。
// 版は起動したときに一度だけ読む。起動し直さなければ、新しい版は答えに出ない。
const SERVER = `const version = require("fs").readFileSync("version.txt", "utf8").trim(); require("http").createServer((q, r) => { let b = ""; q.on("data", (c) => (b += c)); q.on("end", () => r.end(process.env.GREETING + " " + q.method + " " + b + " " + version)); }).listen(Number(process.env.PORT));`;

function rig(port: number, dir: string): RigManifest {
  return parseRigManifest({
    name: "api",
    pool: "node",
    setup: [],
    env: { PORT: String(port), GREETING: "hello" },
    checks: [{ name: "env", command: `test "$GREETING" = hello && test -f ${dir}/service-db.pid` }],
    services: [{ name: "db", command: "echo started >> db-starts.txt; sleep 600", ready: "test -f db-starts.txt" }],
    launch: { command: "node server.js", ready: `curl -s -m 2 http://127.0.0.1:${port}/ | grep -q hello`, timeoutSeconds: 20 },
    probes: [{ name: "api", kind: "http", baseUrl: `http://127.0.0.1:${port}` }],
    playbook: [{ name: "posts", probe: "api", args: ["/items", "POST", '{"name":"shoe"}'], expect: { status: 200, contains: 'hello POST {"name":"shoe"} v2' } }],
  });
}

describe("rig run", () => {
  it("starts the services once, restarts the product on the current code, and runs the end-to-end playbook with the rig's env", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy(`rig-${Math.random().toString(36).slice(2)}`);
    // 空いている port を OS に選ばせる。ほかの試験と同じ port を取り合うと、ready が別の process に答えられてしまう。
    const port = await new Promise<number>((resolve) => {
      const probe = createServer().listen(0, "127.0.0.1", () => {
        const { port: free } = probe.address() as AddressInfo;
        probe.close(() => resolve(free));
      });
    });
    const r = rig(port, runDir(env));
    try {
      await sh(env, `cat > server.js <<'JS'\n${SERVER}\nJS\necho v1 > version.txt`, context);
      // 確かめは周りの部品を起動してから、rig の env を付けて流す。
      const checked = await runRigChecks(env, r, context);
      expect(checked.map((c) => c.result.output)).toEqual([]);
      const first = await runPlaybook(env, r, context);
      expect(first[0]).toContain("v1");
      // builder がコードを直したら、製品は起動し直して今のコードで動く。周りの部品は起動し直さない。
      await sh(env, "echo v2 > version.txt", context);
      expect(await runPlaybook(env, r, context)).toEqual([]);
      // 前の製品は process group ごと止まる。周りの部品は起動し直さない。
      const before = (await sh(env, `cat ${runDir(env)}/product.pid`, context)).output.trim();
      await launchProduct(env, r, context);
      const after = (await sh(env, `cat ${runDir(env)}/product.pid`, context)).output.trim();
      expect(after).not.toBe(before);
      expect((await sh(env, `kill -0 ${before} 2>/dev/null && echo alive || echo gone`, context)).output.trim()).toBe("gone");
      expect((await sh(env, `pgrep -g ${before} >/dev/null && echo alive || echo gone`, context)).output.trim()).toBe("gone");
      expect((await sh(env, "wc -l < db-starts.txt", context)).output.trim()).toBe("1");
      // judge は一度起動したあとも、製品が止まっていれば起動し直す。sandbox を取り直すと、起動した印は残っても製品は動いていない。
      const launched = new Set<string>();
      await ensureProduct(env, r, launched, context);
      const once = (await sh(env, `cat ${runDir(env)}/product.pid`, context)).output.trim();
      await ensureProduct(env, r, launched, context);
      expect((await sh(env, `cat ${runDir(env)}/product.pid`, context)).output.trim()).toBe(once);
      await sh(env, `kill -TERM -- -${once} 2>/dev/null || kill ${once}; for i in $(seq 50); do kill -0 ${once} 2>/dev/null || break; sleep 0.1; done`, context);
      await ensureProduct(env, r, launched, context);
      const again = (await sh(env, `cat ${runDir(env)}/product.pid`, context)).output.trim();
      expect(again).not.toBe(once);
      expect((await sh(env, `kill -0 ${again} 2>/dev/null && echo alive || echo gone`, context)).output.trim()).toBe("alive");
      // ブラウザの open は、動いている製品では起動しなかったと、止まっていた製品では起動したと知り、モデルに知らせる。
      expect(await startProduct(env, r, false, context)).toBe(false);
      await sh(env, `kill -TERM -- -${again} 2>/dev/null || kill ${again}; for i in $(seq 50); do kill -0 ${again} 2>/dev/null || break; sleep 0.1; done`, context);
      expect(await startProduct(env, r, false, context)).toBe(true);
    } finally {
      await sh(env, `for p in ${runDir(env)}/*.pid; do kill -TERM -- -$(cat $p) 2>/dev/null || kill $(cat $p) 2>/dev/null; done; true`, context);
    }
  }, 60_000);

  it("stops a check that hangs at its timeout and a product whose ready never answers at the launch timeout", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy(`rig-${Math.random().toString(36).slice(2)}`);
    // TCP を受けたまま答えない製品。上限の無い curl はここで戻らない。
    const hang = parseRigManifest({
      name: "hang",
      pool: "node",
      setup: [],
      checks: [{ name: "stuck", command: "sleep 30", timeoutSeconds: 1 }],
      launch: { command: `node -e 'require("net").createServer(() => {}).listen(0, "127.0.0.1")'`, ready: "sleep 30", timeoutSeconds: 2 },
      probes: [],
    });
    try {
      const started = Date.now();
      const failed = await runRigChecks(env, hang, context);
      expect(failed.map((f) => f.result.exitCode)).toEqual([124]);
      expect(failed[0]?.result.output).toContain("[stopped after 1 seconds]");
      await expect(launchProduct(env, hang, context)).rejects.toThrow(/did not become ready/);
      expect(Date.now() - started).toBeLessThan(15_000);
    } finally {
      await sh(env, `for p in ${runDir(env)}/*.pid; do kill -TERM -- -$(cat $p) 2>/dev/null || kill $(cat $p) 2>/dev/null; done; true`, context);
    }
  }, 30_000);

  it("reports a product or a service that does not start as a failed check, with the reason, instead of throwing", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy(`rig-${Math.random().toString(36).slice(2)}`);
    const base = { name: "broken", pool: "node", setup: [], checks: [{ name: "t", command: "true" }], probes: [{ name: "p", kind: "exec", command: "true" }] };
    const product = parseRigManifest({ ...base, launch: { command: "echo cannot bind port >&2; exit 1", ready: "false", timeoutSeconds: 1 }, playbook: [{ name: "s", probe: "p", expect: { exitCode: 0 } }] });
    const launched = await verifyRig(env, product, context);
    expect(launched.checks).toEqual([]);
    expect(launched.playbook).toHaveLength(1);
    expect(launched.playbook[0]).toMatch(/^\(launch\): the product did not start: .*cannot bind port/s);
    const service = parseRigManifest({ ...base, services: [{ name: "db", command: "exit 1", ready: "false", timeoutSeconds: 1 }] });
    const started = await verifyRig(env, service, context);
    expect(started.checks.map((c) => c.name)).toEqual(["services"]);
    expect(started.checks[0]?.result.output).toContain("service-db did not become ready");
  }, 30_000);

  it("skips the checks, playbook steps and charters whose when fails in the working tree with the rig's env, and runs the rest", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy(`rig-${Math.random().toString(36).slice(2)}`);
    await sh(env, "echo here > present.txt", context);
    const manifest = parseRigManifest({
      name: "later",
      pool: "node",
      setup: [],
      env: { WANT: "present.txt" },
      checks: [{ name: "now", command: "true", when: 'test -f "$WANT"' }, { name: "storybook", command: "false", when: "test -f web/package.json" }],
      probes: [{ name: "p", kind: "exec", command: "false" }],
      playbook: [{ name: "home", probe: "p", expect: { exitCode: 0 }, when: "test -d web" }],
      explore: [{ name: "share", goal: "share a deck", when: "test -d web" }, { name: "first", goal: "open the home page" }],
    });
    const verified = await verifyRig(env, manifest, context);
    expect(verified.checks).toEqual([]);
    expect(verified.playbook).toEqual([]);
    expect(verified.skipped).toEqual(["check storybook (when: test -f web/package.json)", "playbook step home (when: test -d web)", "charter share (when: test -d web)"]);
    expect(verified.rig.checks.map((c) => c.name)).toEqual(["now"]);
    expect((verified.rig.explore ?? []).map((c) => c.name)).toEqual(["first"]);
    expect(() => parseRigManifest({ ...manifest, checks: [{ name: "x", command: "true", when: " " }] })).toThrow(/empty when/);
  }, 30_000);

  it("stops an http probe against a product that takes the connection but never answers, at the probe's timeout", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy(`rig-${Math.random().toString(36).slice(2)}`);
    // TCP を受けたまま答えない製品。
    const silent = createServer(() => undefined).listen(0, "127.0.0.1");
    await new Promise((resolve) => silent.once("listening", resolve));
    const { port } = silent.address() as AddressInfo;
    try {
      const started = Date.now();
      const seen = await runProbe(env, { name: "api", kind: "http", baseUrl: `http://127.0.0.1:${port}`, timeoutSeconds: 1 }, ["/"], context);
      expect(seen.exitCode).not.toBe(0);
      expect(Date.now() - started).toBeLessThan(10_000);
    } finally {
      silent.close();
    }
  }, 30_000);

  it("refuses services and env that are not well formed", () => {
    const base = { name: "x", pool: "node", setup: [], checks: [{ name: "t", command: "true" }], probes: [] };
    expect(() => parseRigManifest({ ...base, checks: [{ name: "t", command: "true", timeoutSeconds: 0 }] })).toThrow(/timeoutSeconds/);
    expect(() => parseRigManifest({ ...base, env: { "bad-name": "x" } })).toThrow(/environment variable/);
    expect(() => parseRigManifest({ ...base, services: [{ name: "db" }] })).toThrow(/needs a command/);
  });
});

describe("a step that expects a refusal", () => {
  it("passes on any non-zero exit with failed, and an exec step without an exit expectation still needs exit 0", async () => {
    // slidev-spot の PR #38 は、CLI が正しく exit 1 で断る step を、exit の期待を書けずに exit 0 で確かめ、三回落ちた。
    const { runDefinedSteps } = await import("../src/roles/judge.ts");
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    {
      const { env } = await router.heavy(`rig-${Math.random().toString(36).slice(2)}`);
      const rig = { probes: [{ name: "cli", kind: "exec", command: "echo 'no slides.md here' >&2; exit 1" }] } as never;
      const scenarios = [{ name: "refuses", steps: ["the CLI refuses, naming slides.md"] }];
      const step = (expect: Record<string, unknown>) => [{ pattern: "^the CLI refuses", probe: "cli", args: [], expect }];
      expect((await runDefinedSteps(env, rig, scenarios, step({ failed: true, contains: "slides.md" }) as never, context))[0]!.result).toBe("passed");
      expect((await runDefinedSteps(env, rig, scenarios, step({ contains: "slides.md" }) as never, context))[0]!.result).toBe("failed");
      expect((await runDefinedSteps(env, rig, scenarios, step({ exitCode: 2 }) as never, context))[0]!.result).toBe("failed");
    }
  });
});

describe("steps that carry a value or restart the product", () => {
  it("shares $FORMICA_SCENARIO within a scenario, empties it for the next, and relaunches before a relaunch step", async () => {
    // slidev-spot の #79 の QA は publish した deck を id で消す step を、#85 の QA は old-data のあとで製品を起こし直す step を書けなかった。
    const { runDefinedSteps } = await import("../src/roles/judge.ts");
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy(`rig-${Math.random().toString(36).slice(2)}`);
    const starts = `${env.cwd}/starts.txt`;
    const rig = {
      launch: { command: `echo start >> ${starts}; exec sleep 300` },
      probes: [
        { name: "keep", kind: "exec", command: 'echo {0} > "$FORMICA_SCENARIO/id"' },
        { name: "read", kind: "exec", command: 'cat "$FORMICA_SCENARIO/id" 2>/dev/null || echo none' },
        { name: "starts", kind: "exec", command: `wc -l < ${starts}` },
      ],
    } as never;
    const steps = [
      { pattern: "^keep (\\w+)$", probe: "keep" },
      { pattern: "^read (\\w+)$", probe: "read", args: [], expect: { contains: "$1" } },
      { pattern: "^restarted$", probe: "starts", args: [], expect: { contains: "2" }, relaunch: true },
    ];
    await launchProduct(env, rig, context);
    const scenarios = [
      { name: "carries", steps: ["keep abc", "read abc"] },
      { name: "fresh", steps: ["read none"] },
      { name: "relaunch", steps: ["restarted"] },
    ];
    const outcomes = await runDefinedSteps(env, rig, scenarios, steps, context);
    expect(outcomes.map((o) => `${o.scenario}:${o.result}:${o.reason}`)).toEqual(["carries:passed:", "fresh:passed:", "relaunch:passed:"]);
  });
});
