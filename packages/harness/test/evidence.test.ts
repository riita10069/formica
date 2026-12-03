import { execFile } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { MemoryObjectStore, parseRigManifest, textOf } from "@formica/core";
import { MockGitHub } from "@formica/mocks";
import { browserDir, LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { afterEach, describe, expect, it } from "vitest";
import { browse } from "../src/browser-run.ts";
import { sh } from "../src/checks.ts";
import { archiveStoppedWorkspace, collectEvidence, EVIDENCE_LIMITS, keepScreenshots, lastLines, mergeEvidence, redact, STOPPED_ARCHIVE_LIMITS, type EvidenceFile } from "../src/evidence.ts";
import { pushEvidence } from "../src/git-remote.ts";
import { pushRefusal } from "../src/github-policy.ts";
import { publishEvidence, renderEvidence, renderPullRequestBody } from "../src/roles/builder.ts";
import { runDir } from "../src/rig-run.ts";
import { releaseStopped } from "../src/roles/common.ts";

const run = promisify(execFile);
const port = (server: Server) => (server.address() as { port: number }).port;

const routers: SandboxRouter[] = [];
afterEach(async () => {
  for (const r of routers.splice(0)) await r.close(context);
});

async function sandbox() {
  const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 });
  routers.push(router);
  return (await router.heavy(`evidence-${Math.random().toString(36).slice(2)}`)).env;
}

const rig = parseRigManifest({
  name: "shop-web",
  pool: "node",
  setup: ["npm ci"],
  env: { PORT: "3000", DB_PASSWORD: "hunter2-local", API_KEY: "k-123456", SHORT_TOKEN: "ab" },
  checks: [{ name: "unit", command: "npm test" }],
  services: [{ name: "db", command: "postgres -D /tmp/db", ready: "pg_isready" }],
  launch: { command: "node app.js", ready: "curl -sf http://127.0.0.1:3000/" },
  probes: [{ name: "web", kind: "browser", baseUrl: "http://127.0.0.1:3000" }],
  playbook: [{ name: "home", probe: "web", args: ["/"], expect: {} }],
});

describe("the evidence a builder leaves on its pull request", () => {
  it("hides the values of secret-looking rig env keys in logs, and keeps the end of long logs", () => {
    const log = "connect postgres://app:hunter2-local@db\nkey=k-123456 port=3000 ab\n";
    expect(redact(log, rig.env)).toBe("connect postgres://app:[redacted]@db\nkey=[redacted] port=3000 ab\n");
    const long = Array.from({ length: 1000 }, (_, i) => `line ${i}`).join("\n");
    const kept = lastLines(long, EVIDENCE_LIMITS.logLines).split("\n");
    expect(kept).toHaveLength(EVIDENCE_LIMITS.logLines + 1);
    expect(kept[0]).toMatch(/600 earlier lines omitted/);
    expect(kept.at(-1)).toBe("line 999");
    expect(lastLines("a\nb\n", 400)).toBe("a\nb");
  });

  it("reads a charter screenshot from the copy kept when it was recorded, after the sandbox lost its /tmp", async () => {
    // #51: 長い件の終わりに証拠を集めるころには、sandbox が眠って /tmp が消え、先に歩いた charter のスクショが無かった。
    const env = await sandbox();
    const objects = new MemoryObjectStore();
    const shots = `${browserDir(env.cwd, "walker")}/shots`;
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    await sh(env, `mkdir -p ${shots} && echo ${png} | base64 -d > ${shots}/kept.png`, context);
    await keepScreenshots(env, objects, [`${shots}/kept.png`, `${shots}/never-taken.png`], context);
    await sh(env, `rm -rf ${browserDir(env.cwd, "walker")}`, context);
    const { manifest } = await collectEvidence(env, objects, { prefix: "bundles/s1/evidence/kept", sha: "b".repeat(40), rig, screenshots: [{ label: "charter share-link", path: `${shots}/kept.png` }, { label: "charter gone", path: `${shots}/never-taken.png` }], checks: [] }, context);
    expect(manifest.files.filter((f) => f.kind === "image").map((f) => f.label)).toEqual(["charter share-link"]);
    expect(manifest.dropped.some((d) => d.startsWith("charter gone: could not read"))).toBe(true);
  });

  it("collects screenshots, the newest videos and redacted log tails from the sandbox within the limits", async () => {
    const env = await sandbox();
    const objects = new MemoryObjectStore();
    const shots = `${browserDir(env.cwd)}/shots`;
    const png = Buffer.from("89504e470d0a1a0a", "hex").toString("base64");
    await sh(env, `mkdir -p ${shots} ${browserDir(env.cwd)}/videos ${browserDir(env.cwd, "child-1")}/videos ${runDir(env)}`, context);
    await sh(env, `for i in $(seq 1 24); do echo ${png} | base64 -d > ${shots}/s$i.png; done; head -c ${EVIDENCE_LIMITS.maxBytes + 1} /dev/zero > ${shots}/huge.png`, context);
    await sh(env, `echo old > ${browserDir(env.cwd)}/videos/a.webm; touch -d '2 hours ago' ${browserDir(env.cwd)}/videos/a.webm; echo mid > ${browserDir(env.cwd)}/videos/b.webm; touch -d '1 hour ago' ${browserDir(env.cwd)}/videos/b.webm; echo new > ${browserDir(env.cwd, "child-1")}/videos/c.webm`, context);
    await sh(env, `for i in $(seq 1 450); do echo "line $i password hunter2-local"; done > ${runDir(env)}/product.log; echo ready > ${runDir(env)}/service-db.log`, context);
    const screenshots = [{ label: "charter checkout", path: `${shots}/huge.png` }, ...Array.from({ length: 24 }, (_, i) => ({ label: `charter c${i + 1}`, path: `${shots}/s${i + 1}.png` }))];
    const { key, manifest } = await collectEvidence(env, objects, { prefix: "bundles/s1/evidence/abc", sha: "a".repeat(40), rig, screenshots, checks: [{ name: "unit", output: "ok API_KEY=k-123456" }] }, context);

    expect(key).toBe("bundles/s1/evidence/abc/manifest.json");
    expect(JSON.parse(textOf(await objects.get(key))!)).toEqual(manifest);
    const of = (kind: EvidenceFile["kind"]) => manifest.files.filter((f) => f.kind === kind);
    expect(of("image")).toHaveLength(EVIDENCE_LIMITS.images);
    expect(manifest.dropped.some((d) => /charter checkout: \d+ bytes is over/.test(d))).toBe(true);
    expect(manifest.dropped.filter((d) => /over the 20 screenshot limit/.test(d))).toHaveLength(4);
    // 新しい動画から二つ。子の scope のブラウザが録ったものも数える。
    expect(await Promise.all(of("video").map(async (f) => textOf(await objects.get(f.key))?.trim()))).toEqual(["new", "mid"]);
    const logs = Object.fromEntries(await Promise.all(of("log").map(async (f) => [f.name, textOf(await objects.get(f.key))!] as const)));
    expect(Object.keys(logs).sort()).toEqual(["check-unit.log", "product.log", "service-db.log"]);
    expect(logs["product.log"]).not.toContain("hunter2-local");
    expect(logs["product.log"]!.split("\n")).toHaveLength(EVIDENCE_LIMITS.logLines);
    expect(logs["product.log"]!.split("\n").at(-1)).toBe("line 450 password [redacted]");
    expect(logs["check-unit.log"]).toBe("ok API_KEY=[redacted]");
    // 集めた動画は消し、次の一件の run が前の件の動画を出さない。
    expect((await sh(env, `ls ${browserDir(env.cwd)}*/videos 2>/dev/null | wc -l`, context)).output.trim()).toBe("0");
  }, 60_000);

  it("keeps the later items' files first when it merges the evidence of a pull request", () => {
    const file = (kind: EvidenceFile["kind"], name: string): EvidenceFile => ({ kind, name, key: `k/${name}`, label: name, bytes: 1 });
    const first = { sha: "1", files: [...Array.from({ length: 15 }, (_, i) => file("image", `a${i}.png`)), file("video", "session-1.webm"), file("log", "product.log")], dropped: [] };
    const second = { sha: "2", files: [...Array.from({ length: 15 }, (_, i) => file("image", `b${i}.png`)), file("video", "session-1.webm"), file("video", "session-2.webm"), file("log", "product.log")], dropped: ["x: over"] };
    const { files, dropped } = mergeEvidence([first, second]);
    expect(files.filter((f) => f.kind === "image")).toHaveLength(EVIDENCE_LIMITS.images);
    expect(files.filter((f) => f.kind === "image").slice(0, 15).every((f) => f.name.startsWith("2-b"))).toBe(true);
    expect(files.filter((f) => f.kind === "video").map((f) => f.name)).toEqual(["2-session-1.webm", "2-session-2.webm"]);
    expect(files.filter((f) => f.kind === "log").map((f) => f.key)).toEqual(["k/product.log"]);
    expect(dropped).toContain("x: over");
    expect(dropped.filter((d) => /over the image limit/.test(d))).toHaveLength(10);
  });

  it("asks the sandbox browser to record video only when the target says so", async () => {
    const commands: string[] = [];
    const env = {
      cwd: "/work",
      exec: (argv: string[], options: { onOutput?: (t: string) => void }) => {
        commands.push(argv.join(" "));
        options.onOutput?.('{"ok":true,"problems":{"console":[],"errors":[],"failedRequests":[]}}\n');
        return Promise.resolve({ ok: true, value: { exitCode: 0 } });
      },
    } as unknown as ExecutionEnv;
    await browse(env, { action: "snapshot" }, { base: "http://127.0.0.1:3000", hosts: [] }, context);
    await browse(env, { action: "snapshot" }, { base: "http://127.0.0.1:3000", hosts: [], video: true }, context);
    expect(commands[0]).not.toContain("FORMICA_BROWSER_VIDEO");
    expect(commands[1]).toContain("FORMICA_BROWSER_VIDEO=1");
  });

  it("writes a pull request body from the plan, the builder's summaries and the rig, without marks or secrets", () => {
    const body = renderPullRequestBody(
      {
        number: 4,
        items: [
          { title: "Search page", detail: "d" },
          { title: "Cart <!-- formica:approved -->", detail: "d" },
          { title: "Checkout", detail: "d" },
        ],
        index: 2,
        summaries: ["Added /search with a form.\nTests cover empty queries.", "Cart keeps items <!-- formica:pushed -->"],
        sha: "b".repeat(40),
        evidenceBranch: "formica/evidence-issue-4",
      },
      rig,
    );
    expect(body.startsWith("Closes #4\n")).toBe(true);
    expect(body).toContain("1. [x] Search page");
    expect(body).toContain("> Added /search with a form.\n> Tests cover empty queries.");
    expect(body).toContain("3. [ ] Checkout");
    expect(body).toContain("## How to try it");
    expect(body).toContain("npm ci");
    expect(body).toContain("postgres -D /tmp/db");
    expect(body).toContain("node app.js");
    expect(body).toContain("`http://127.0.0.1:3000`");
    expect(body).toContain("PORT=3000");
    expect(body).toContain("DB_PASSWORD=[redacted]");
    expect(body).not.toContain("hunter2-local");
    expect(body).not.toContain("<!--");
    expect(body).toContain("formica/evidence-issue-4");
  });

  it("renders the evidence comment with screenshots inline and links to recordings and logs", () => {
    const files: EvidenceFile[] = [
      { kind: "image", name: "1-charter-search.png", key: "k1", label: "charter search", bytes: 10 },
      { kind: "video", name: "1-session-1.webm", key: "k2", label: "browser session 1", bytes: 4096 },
      { kind: "log", name: "product.log", key: "k3", label: "product log", bytes: 5 },
    ];
    const body = renderEvidence({ web: "https://github.com/acme/shop", branch: "formica/evidence-issue-4", commit: "c".repeat(40), dir: "bbbbbbbbbbbb", sha: "b".repeat(40), files, dropped: ["huge: over"] });
    const at = `https://github.com/acme/shop/blob/${"c".repeat(40)}/bbbbbbbbbbbb`;
    expect(body.startsWith("<!-- formica:evidence -->\n")).toBe(true);
    expect(body).toContain(`![charter search](${at}/1-charter-search.png?raw=true)`);
    expect(body).toContain(`- [browser session 1](${at}/1-session-1.webm?raw=true) (4 KB, webm)`);
    expect(body).toContain(`- [product log](${at}/product.log)`);
    expect(body).toContain("- huge: over");
  });

  it("pushes the evidence to its own orphan branch through a push the credential proxy lets the builder make", async () => {
    expect(pushRefusal("builder", Buffer.from(`0000`))).toBeUndefined();
    const pkt = (line: string) => `${(line.length + 4).toString(16).padStart(4, "0")}${line}`;
    expect(pushRefusal("builder", Buffer.from(`${pkt(`${"0".repeat(40)} ${"b".repeat(40)} refs/heads/formica/evidence-issue-4\0report-status`)}0000PACK`))).toBeUndefined();

    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", apps: { ghs_builder: "formica-builder[bot]" } });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const git = { baseUrl: `http://127.0.0.1:${port(server)}`, token: () => Promise.resolve("ghs_builder") };
    const objects = new MemoryObjectStore();
    try {
      await objects.put("e/1/shot.png", Buffer.from("png-1"));
      await objects.put("e/1/product.log", "log-1");
      await objects.put("e/1/manifest.json", JSON.stringify({ sha: "1".repeat(40), files: [{ kind: "image", name: "shot.png", key: "e/1/shot.png", label: "charter home", bytes: 5 }, { kind: "log", name: "product.log", key: "e/1/product.log", label: "product log", bytes: 5 }], dropped: [] }));
      const comment = await publishEvidence(git, objects, { repo: "acme/shop", branch: "formica/evidence-issue-4", sha: "1".repeat(40), keys: ["e/1/manifest.json"], web: "https://github.com/acme/shop" });
      expect(comment).toMatch(/^<!-- formica:evidence -->/);
      expect(comment).toContain("/111111111111/1-shot.png?raw=true");
      expect(github.fileOnBranch("acme/shop", "formica/evidence-issue-4", "111111111111/1-shot.png")).toBe("png-1");
      expect(github.fileOnBranch("acme/shop", "formica/evidence-issue-4", "111111111111/product.log")).toBe("log-1");
      // 次の head の証拠は前の commit の上に積み、前の dir を残す。
      const second = await pushEvidence(git, objects, { repo: "acme/shop", branch: "formica/evidence-issue-4", dir: "222222222222", files: [{ name: "product.log", key: "e/1/product.log" }], readme: "# two\n", message: "two" });
      expect(github.fileOnBranch("acme/shop", "formica/evidence-issue-4", "222222222222/README.md")).toBe("# two");
      expect(github.fileOnBranch("acme/shop", "formica/evidence-issue-4", "111111111111/product.log")).toBe("log-1");
      const clone = mkdtempSync(join(tmpdir(), "evidence-"));
      await run("git", ["clone", "-q", "--branch", "formica/evidence-issue-4", `${git.baseUrl}/acme/shop.git`, clone], { env: { ...process.env, GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "http.extraHeader", GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from("x-access-token:ghs_builder").toString("base64")}` } });
      // 製品の履歴を持たない orphan の branch で、main の README は入らない。
      const log = (await run("git", ["-C", clone, "log", "--format=%H %s"])).stdout.trim().split("\n");
      expect(log).toHaveLength(2);
      expect(log[0]).toBe(`${second} two`);
      await expect(pushEvidence(git, objects, { repo: "acme/shop", branch: "formica/issue-4", dir: "x", files: [], readme: "", message: "m" })).rejects.toThrow(/formica\/evidence-/);
      await expect(pushEvidence(git, objects, { repo: "acme/shop", branch: "formica/evidence-issue-4", dir: "../x", files: [], readme: "", message: "m" })).rejects.toThrow(/Not an evidence directory/);
    } finally {
      await github.close();
    }
  }, 60_000);
});

describe("the archive of a stopped run's workspace", () => {
  it("packs the workspace and the rig's process logs, leaving out dependencies, ignored files and git objects", async () => {
    const env = await sandbox();
    await sh(env, "git init -q . && mkdir -p src node_modules/dep dist && echo code > src/app.ts && echo dep > node_modules/dep/index.js && echo 'dist/' > .gitignore && echo built > dist/out.js", context);
    await sh(env, `mkdir -p ${runDir(env)} && echo 'listening on 3000' > ${runDir(env)}/app.log`, context);
    const objects = new MemoryObjectStore();
    const key = await archiveStoppedWorkspace(env, (k, b) => objects.put(k, b), "bundles/builder-1/evidence/stopped", context, new Date("2026-12-01T00:00:00Z"));
    expect(key).toBe("bundles/builder-1/evidence/stopped/stopped-2026-12-01T00-00-00-000Z.tar.gz");
    const dir = mkdtempSync(join(tmpdir(), "stopped-"));
    writeFileSync(join(dir, "a.tgz"), (await objects.get(key))!);
    const listed = (await run("tar", ["-tzf", join(dir, "a.tgz")])).stdout.split("\n");
    expect(listed).toContain("src/app.ts");
    expect(listed).toContain(`${runDir(env).slice(1)}/app.log`);
    expect(listed).toContain(".gitignore");
    expect(listed).toContain(".git/HEAD");
    expect(listed.some((l) => l.includes("node_modules") || l.includes("dist/") || l.includes(".git/objects/"))).toBe(false);
    // sandbox の中の一時の包みは消す。
    expect((await sh(env, "ls /tmp/formica-stopped-2026-12-01T00-00-00-000Z.tar.gz 2>/dev/null | wc -l", context)).output.trim()).toBe("0");
  });

  it("archives a stopped session's connected sandbox before releasing it, and still releases it when archiving fails", async () => {
    const provider = new LocalDaemonProvider();
    const router = new SandboxRouter({ provider, pool: "node", idleMs: 60_000 });
    routers.push(router);
    const { env } = await router.heavy("builder-9");
    await sh(env, "echo work > work.txt", context);
    const objects = new MemoryObjectStore();
    const logs: string[] = [];
    await releaseStopped({ router, log: (m) => logs.push(m) }, "builder-9", { prefix: "bundles/builder-9/evidence/stopped", put: (k, b) => objects.put(k, b) }, context);
    expect((await objects.list("bundles/builder-9/evidence/stopped/")).filter((k) => k.endsWith(".tar.gz"))).toHaveLength(1);
    expect(await router.ifLive("builder-9", () => Promise.resolve(true))).toBeUndefined();
    await router.heavy("builder-10");
    await releaseStopped({ router, log: (m) => logs.push(m) }, "builder-10", { prefix: "p", put: () => Promise.reject(new Error("denied")) }, context);
    expect(logs).toContain("could not archive the stopped sandbox");
    expect(await router.ifLive("builder-10", () => Promise.resolve(true))).toBeUndefined();
  });

  it("leaves the git status and diff instead when the archive cannot be kept", async () => {
    const env = await sandbox();
    await sh(env, "git init -q . && git -c user.email=a@b -c user.name=a commit -q --allow-empty -m base && echo changed > file.txt", context);
    const unreadable = new Proxy(env, { get: (t, p, r) => (p === "readBinaryFile" ? () => Promise.resolve({ ok: false, error: new Error("too big") }) : Reflect.get(t, p, r)) as unknown });
    const objects = new MemoryObjectStore();
    const key = await archiveStoppedWorkspace(unreadable, (k, b) => objects.put(k, b), "p", context, new Date("2026-12-01T00:00:00Z"));
    expect(key).toBe("p/stopped-2026-12-01T00-00-00-000Z.txt");
    const text = textOf(await objects.get(key))!;
    expect(text).toContain("The workspace archive was not kept");
    expect(text).toContain("?? file.txt");
    expect(STOPPED_ARCHIVE_LIMITS.maxBytes).toBeLessThanOrEqual(64 * 1024 * 1024);
  });
});
