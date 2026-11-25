import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { parseRigManifest, type RigManifest } from "@formica/core";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { sh } from "../src/checks.ts";
import { launchProduct, runPlaybook, runRigChecks } from "../src/rig-run.ts";

const routers: SandboxRouter[] = [];
afterEach(async () => {
  for (const r of routers.splice(0)) await r.close(context);
});

// 製品は小さな HTTP の API で、周りの部品の DB の代わりに、起動した回数を数えるだけの process を置く。
// 版は起動したときに一度だけ読む。起動し直さなければ、新しい版は答えに出ない。
const SERVER = `const version = require("fs").readFileSync("version.txt", "utf8").trim(); require("http").createServer((q, r) => { let b = ""; q.on("data", (c) => (b += c)); q.on("end", () => r.end(process.env.GREETING + " " + q.method + " " + b + " " + version)); }).listen(Number(process.env.PORT));`;

function rig(port: number): RigManifest {
  return parseRigManifest({
    name: "api",
    pool: "node",
    setup: [],
    env: { PORT: String(port), GREETING: "hello" },
    checks: [{ name: "env", command: 'test "$GREETING" = hello && test -f /tmp/formica-run/service-db.pid' }],
    services: [{ name: "db", command: "echo started >> db-starts.txt; sleep 600", ready: "test -f db-starts.txt" }],
    launch: { command: "node server.js", ready: `curl -sf -o /dev/null http://127.0.0.1:${port}/ -X HEAD || curl -s http://127.0.0.1:${port}/ >/dev/null`, timeoutSeconds: 20 },
    probes: [{ name: "api", kind: "http", baseUrl: `http://127.0.0.1:${port}` }],
    playbook: [{ name: "posts", probe: "api", args: ["/items", "POST", '{"name":"shoe"}'], expect: { status: 200, contains: 'hello POST {"name":"shoe"} v2' } }],
  });
}

describe("rig run", () => {
  it("starts the services once, restarts the product on the current code, and runs the end-to-end playbook with the rig's env", async () => {
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy(`rig-${Math.random().toString(36).slice(2)}`);
    const port = 20000 + Math.floor(Math.random() * 20000);
    const r = rig(port);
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
      await launchProduct(env, r, context);
      expect((await sh(env, "wc -l < db-starts.txt", context)).output.trim()).toBe("1");
      // 前の製品は process group ごと止まり、動いている node は一つだけ。
      expect((await sh(env, "pgrep -fc 'node server.js'", context)).output.trim()).toBe("1");
    } finally {
      await sh(env, "for p in /tmp/formica-run/*.pid; do kill -TERM -- -$(cat $p) 2>/dev/null || kill $(cat $p) 2>/dev/null; done; true", context);
    }
  }, 60_000);

  it("refuses services and env that are not well formed", () => {
    const base = { name: "x", pool: "node", setup: [], checks: [{ name: "t", command: "true" }], probes: [] };
    expect(() => parseRigManifest({ ...base, env: { "bad-name": "x" } })).toThrow(/environment variable/);
    expect(() => parseRigManifest({ ...base, services: [{ name: "db" }] })).toThrow(/needs a command/);
  });
});
