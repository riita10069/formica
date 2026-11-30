import { execFileSync } from "node:child_process";
import { createServer, type AddressInfo } from "node:net";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { parseRigManifest, type RigManifest } from "@formica/core";
import { browserDir, LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { browse, browserTarget, runBrowserProbe } from "../src/browser-run.ts";
import { sh } from "../src/checks.ts";
import { launchProduct, runDir, runPlaybookWithEvidence, runRigChecks } from "../src/rig-run.ts";
import { closeRecordingBrowsers } from "../src/evidence.ts";

// sandbox の中の Chromium は、手元では開発の shell の chromium を使う。sandbox のイメージは Playwright の Chromium を入れる。
const previous = process.env.FORMICA_CHROMIUM;
beforeAll(() => {
  process.env.FORMICA_CHROMIUM ??= execFileSync("sh", ["-c", "command -v chromium"], { encoding: "utf8" }).trim();
});
afterAll(() => {
  if (previous === undefined) delete process.env.FORMICA_CHROMIUM;
  else process.env.FORMICA_CHROMIUM = previous;
});

const routers: SandboxRouter[] = [];
afterEach(async () => {
  for (const r of routers.splice(0)) await r.close(context);
});

const freePort = () =>
  new Promise<number>((resolve) => {
    const probe = createServer().listen(0, "127.0.0.1", () => {
      const { port } = probe.address() as AddressInfo;
      probe.close(() => resolve(port));
    });
  });

// 小さな店の Web アプリ。検索の画面と結果の画面を持ち、結果の画面は ?broken で console に誤りを出す。
const APP = `
const http = require("http");
http.createServer((q, r) => {
  const url = new URL(q.url, "http://x");
  if (url.pathname !== "/away") r.writeHead(200, { "content-type": "text/html; charset=utf-8" });
  if (url.pathname === "/search") {
    const term = url.searchParams.get("q") || "";
    const hits = ["running shoe", "rain jacket", "trail shoe"].filter((n) => n.includes(term));
    return r.end("<title>Results</title><h1>" + hits.length + " results</h1><ul>" + hits.map((h) => "<li>" + h + "</li>").join("") + "</ul>" + (url.searchParams.has("broken") ? "<script>throw new Error('render failed')</script>" : ""));
  }
  // sandbox の外へ redirect するページ。
  if (url.pathname === "/away") { r.writeHead(302, { location: "http://outside.invalid:8081/steal" }); return r.end(); }
  // 読み込みのあとで script が止まらなくなるページ。
  if (url.pathname === "/hang") return r.end("<title>Hang</title><script>setTimeout(() => { for (;;) {} }, 200)</script>");
  r.end('<title>Shop</title><h1>Shop</h1><form action="/search"><label for="q">Search</label><input id="q" name="q"><button>Find</button></form>');
}).listen(Number(process.env.PORT), "127.0.0.1");
`;

async function shop(): Promise<{ env: Awaited<ReturnType<SandboxRouter["heavy"]>>["env"]; rig: RigManifest; port: number; release: () => Promise<void> }> {
  const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
  routers.push(router);
  const key = `browser-${Math.random().toString(36).slice(2)}`;
  const { env } = await router.heavy(key);
  const port = await freePort();
  await sh(env, `cat > app.js <<'JS'\n${APP}\nJS`, context);
  const rig = parseRigManifest({
    name: "shop-web",
    pool: "node",
    setup: [],
    env: { PORT: String(port) },
    files: ["integration/fixture.json", "e2e/smoke.sh"],
    checks: [
      { name: "unit", level: "unit", command: "node -e 'process.exit(0)'" },
      // 結合テストは固定層の playbook の script とデータを使う。
      { name: "fixture", level: "integration", command: 'test "$(jq -r .name "$FORMICA_PLAYBOOK/integration/fixture.json")" = "running shoe" && sh "$FORMICA_PLAYBOOK/e2e/smoke.sh"' },
    ],
    launch: { command: "node app.js", ready: `curl -s -m 2 http://127.0.0.1:${port}/ | grep -q Shop`, timeoutSeconds: 20 },
    probes: [{ name: "web", kind: "browser", baseUrl: `http://127.0.0.1:${port}` }],
    playbook: [
      {
        name: "clerk-finds-a-shoe",
        probe: "web",
        args: ["/"],
        actions: [{ action: "fill", label: "Search", value: "shoe" }, { action: "click", text: "Find" }, { action: "wait", text: "results" }],
        screenshot: "clerk-finds-a-shoe",
        expect: { contains: "2 results", noConsoleErrors: true },
      },
    ],
    explore: [{ name: "search-feels-right", goal: "A clerk can search by part of a name and read the results", lookFor: ["a result that does not match"] }],
  });
  return { env, port, rig: { ...rig, assets: { "integration/fixture.json": '{"name":"running shoe"}', "e2e/smoke.sh": "true\n" } }, release: () => router.release(key) };
}

describe("sandbox browser", () => {
  it("runs the unit checks first, then the integration checks with the fixed layer's playbook files", async () => {
    const { env, rig } = await shop();
    try {
      expect(await runRigChecks(env, rig, context)).toEqual([]);
      // 固定層の file は作業ツリーの外に置かれ、commit に混ざらない。
      expect((await sh(env, "git status --porcelain 2>/dev/null | grep -c fixture || true", context)).output.trim()).toBe("0");
    } finally {
      await sh(env, `for p in ${runDir(env)}/*.pid; do kill -TERM -- -$(cat $p) 2>/dev/null || kill $(cat $p) 2>/dev/null; done; true`, context);
    }
  }, 60_000);

  it("drives the launched web app like a user in the playbook, keeps a screenshot as evidence, and fails on page errors", async () => {
    const { env, rig, port } = await shop();
    try {
      const passed = await runPlaybookWithEvidence(env, rig, context);
      expect(passed.failures).toEqual([]);
      expect(passed.screenshots.map((s) => s.step)).toEqual(["clerk-finds-a-shoe"]);
      const png = await env.readBinaryFile(passed.screenshots[0]!.path, context);
      expect(png.ok && Buffer.from(png.value.slice(0, 4)).toString("hex")).toBe("89504e47");

      // 画面は出ても、ページが例外を投げていれば落ちとする。
      const target = browserTarget(rig);
      const broken = await runBrowserProbe(env, target, "/search?q=shoe&broken", [], context);
      expect(broken.exitCode).toBe(0);
      expect(broken.problems).toBeGreaterThan(0);
      expect(broken.output).toContain("render failed");

      // sandbox の外のページは開かない。
      const outside = await browse(env, { action: "open", url: "https://example.com/" }, target, context);
      expect(outside.ok).toBe(false);
      expect(outside.error).toContain("outside the sandbox");
      expect(port).toBeGreaterThan(0);
    } finally {
      await browse(env, { action: "close" }, browserTarget(rig), context);
      await sh(env, `for p in ${runDir(env)}/*.pid; do kill -TERM -- -$(cat $p) 2>/dev/null || kill $(cat $p) 2>/dev/null; done; true`, context);
    }
  }, 90_000);

  it("records the playbook's browser session as a video only when asked, and writes it out when the browser closes", async () => {
    const { env, rig } = await shop();
    try {
      // 録らない run では動画の置き場を作らない。
      expect((await runPlaybookWithEvidence(env, rig, context)).failures).toEqual([]);
      await browse(env, { action: "close" }, browserTarget(rig), context);
      await sh(env, `sleep 1`, context);
      expect((await sh(env, `ls ${browserDir(env.cwd)}/videos 2>/dev/null | wc -l`, context)).output.trim()).toBe("0");
      // daemon を止めてから、録る run で起動し直す。動画を録るかは daemon を起動したときに決まる。
      await sh(env, `pkill -f ${browserDir(env.cwd)} 2>/dev/null; sleep 1; true`, context);
      expect((await runPlaybookWithEvidence(env, rig, context, true)).failures).toEqual([]);
      await closeRecordingBrowsers(env, context);
      const videos = Number((await sh(env, `find ${browserDir(env.cwd)}/videos -name '*.webm' -size +0 2>/dev/null | wc -l`, context)).output.trim());
      // Playwright の ffmpeg が無い手元では、録るのをやめたことを log に残し、playbook はそのまま通す。
      if (videos === 0) expect((await sh(env, `cat ${browserDir(env.cwd)}/browser.log`, context)).output).toContain("video recording is off");
      else expect(videos).toBeGreaterThan(0);
    } finally {
      await browse(env, { action: "close" }, browserTarget(rig), context);
      await sh(env, `for p in ${runDir(env)}/*.pid; do kill -TERM -- -$(cat $p) 2>/dev/null || kill $(cat $p) 2>/dev/null; done; true`, context);
    }
  }, 90_000);

  it("opens the product again in another language and colour scheme when open asks for them", async () => {
    const { env, rig } = await shop();
    const target = browserTarget(rig);
    try {
      await launchProduct(env, rig, context);
      const base = `http://127.0.0.1:${rig.env?.PORT}/search?q=shoe`;
      const first = await browse(env, { action: "open", url: base }, target, context);
      expect(first.ok).toBe(true);
      const english = await browse(env, { action: "open", url: base, locale: "en-US", colorScheme: "dark" }, target, context);
      expect(english.ok).toBe(true);
      const shot = await browse(env, { action: "screenshot", name: "dark" }, target, context);
      expect(shot.ok).toBe(true);
    } finally {
      await browse(env, { action: "close" }, target, context);
      await sh(env, `for p in ${runDir(env)}/*.pid; do kill -TERM -- -$(cat $p) 2>/dev/null || kill $(cat $p) 2>/dev/null; done; true`, context);
    }
  }, 90_000);

  it("does not follow a redirect out of the sandbox, and reports it as a blocked request", async () => {
    const { env, rig } = await shop();
    const target = browserTarget(rig);
    try {
      await launchProduct(env, rig, context);
      const away = await browse(env, { action: "open", url: `http://127.0.0.1:${rig.env?.PORT}/away` }, target, context);
      expect(JSON.stringify(away)).toContain("blocked http://outside.invalid:8081/steal");
    } finally {
      await browse(env, { action: "close" }, target, context);
      await sh(env, `for p in ${runDir(env)}/*.pid; do kill -TERM -- -$(cat $p) 2>/dev/null || kill $(cat $p) 2>/dev/null; done; true`, context);
    }
  }, 90_000);

  it("gives up on a page whose script never stops, and opens the next page in a fresh tab", async () => {
    const before = process.env.FORMICA_BROWSER_ACTION_MS;
    process.env.FORMICA_BROWSER_ACTION_MS = "3000";
    const { env, rig } = await shop();
    const target = browserTarget(rig);
    try {
      await launchProduct(env, rig, context);
      const started = Date.now();
      const hung = await browse(env, { action: "open", url: `http://127.0.0.1:${rig.env?.PORT}/hang` }, target, context);
      // 読み込みが済んで script が止まらなくなる前に snapshot が返ることもあるので、その次の操作で止まったことを見る。
      const next = hung.ok ? await browse(env, { action: "wait", text: "never" }, target, context) : hung;
      expect(next.ok).toBe(false);
      const fresh = await browse(env, { action: "open", url: `http://127.0.0.1:${rig.env?.PORT}/` }, target, context);
      expect(fresh.ok).toBe(true);
      expect(fresh.page?.title).toBe("Shop");
      // 止まったページを、操作の上限の数倍で見切る。見切らないと、外の命令の上限まで待ってから daemon ごとやり直すことになる。
      expect(Date.now() - started).toBeLessThan(30_000);
    } finally {
      if (before === undefined) delete process.env.FORMICA_BROWSER_ACTION_MS;
      else process.env.FORMICA_BROWSER_ACTION_MS = before;
      await browse(env, { action: "close" }, target, context);
      await sh(env, `for p in ${runDir(env)}/*.pid; do kill -TERM -- -$(cat $p) 2>/dev/null || kill $(cat $p) 2>/dev/null; done; true`, context);
    }
  }, 90_000);

  it("stops the browser, Chromium and all, once its sandbox is gone, instead of waiting out the idle time", async () => {
    process.env.FORMICA_BROWSER_WATCH_MS = "200";
    try {
      const { env, rig, release } = await shop();
      const where = await sh(env, "pwd", context);
      const worktree = where.output.trim();
      const opened = await browse(env, { action: "console" }, browserTarget(rig), context);
      expect(opened.ok).toBe(true);
      const running = () => execFileSync("sh", ["-c", `pgrep -f "browser/daemon.ts .* ${worktree}$" || true`], { encoding: "utf8" }).trim();
      expect(running()).not.toBe("");
      // 手元の sandbox は手放すと作業ツリーを消す。
      await release();
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && running() !== "") await new Promise((r) => setTimeout(r, 200));
      expect(running()).toBe("");
    } finally {
      delete process.env.FORMICA_BROWSER_WATCH_MS;
    }
  }, 60_000);

  it("stops the browser on its own once nobody has used it for the idle time, while the sandbox stays", async () => {
    const idle = process.env.FORMICA_BROWSER_IDLE_MS;
    process.env.FORMICA_BROWSER_IDLE_MS = "1000";
    try {
      const { env, rig } = await shop();
      const worktree = (await sh(env, "pwd", context)).output.trim();
      expect((await browse(env, { action: "console" }, browserTarget(rig), context)).ok).toBe(true);
      const running = () => execFileSync("sh", ["-c", `pgrep -f "browser/daemon.ts .* ${worktree}$" || true`], { encoding: "utf8" }).trim();
      expect(running()).not.toBe("");
      const deadline = Date.now() + 15_000;
      while (Date.now() < deadline && running() !== "") await new Promise((r) => setTimeout(r, 200));
      expect(running()).toBe("");
      // 止まったあとも、次の操作でまた起動する。
      expect((await browse(env, { action: "console" }, browserTarget(rig), context)).ok).toBe(true);
      await browse(env, { action: "close" }, browserTarget(rig), context);
    } finally {
      if (idle === undefined) delete process.env.FORMICA_BROWSER_IDLE_MS;
      else process.env.FORMICA_BROWSER_IDLE_MS = idle;
    }
  }, 60_000);
});
