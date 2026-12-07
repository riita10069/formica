import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MemoryObjectStore } from "@formica/core";
import { MockGitHub } from "@formica/mocks";
import { describe, expect, it } from "vitest";
import { branchName, fetchBranch, pushBundle } from "../src/git-remote.ts";

const run = promisify(execFile);
const port = (server: Server) => (server.address() as { port: number }).port;

describe("git through a role's GitHub App", () => {
  it("fetches a branch into a bundle and pushes a new commit only under formica/", async () => {
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", apps: { ghs_builder: "formica-builder[bot]" } });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const git = { baseUrl: `http://127.0.0.1:${port(server)}`, token: () => Promise.resolve("ghs_builder") };
    const objects = new MemoryObjectStore();
    try {
      const base = await fetchBranch(git, objects, "acme/shop", "main", "builder");
      expect(base.bundleKey).toBe(`bases/builder/acme/shop/${base.sha}.bundle`);
      // sandbox の作業を真似て、bundle から作業ツリーを作り、commit を足して bundle にする。
      const work = mkdtempSync(join(tmpdir(), "work-"));
      writeFileSync(join(work, "base.bundle"), (await objects.get(base.bundleKey))!);
      await run("git", ["clone", "-q", join(work, "base.bundle"), join(work, "repo")]);
      writeFileSync(join(work, "repo", "search.txt"), "search\n");
      const g = (...args: string[]) => run("git", ["-C", join(work, "repo"), "-c", "user.name=f", "-c", "user.email=f@x", ...args]);
      await g("add", "-A");
      await g("commit", "-qm", "search");
      const sha = (await g("rev-parse", "HEAD")).stdout.trim();
      await g("bundle", "create", "-q", join(work, "work.bundle"), "HEAD");
      await objects.put("bundles/builder-1/work.bundle", readFileSync(join(work, "work.bundle")));
      await pushBundle(git, objects, { repo: "acme/shop", bundleKey: "bundles/builder-1/work.bundle", sha, branch: "formica/issue-1" });
      expect(github.fileOnBranch("acme/shop", "formica/issue-1", "search.txt")).toBe("search");
      // 続きから作ったときは、作り始めた head のままの branch だけを置き換え、ほかの人が積んでいれば断る。
      writeFileSync(join(work, "repo", "count.txt"), "count\n");
      await g("add", "-A");
      await g("commit", "-qm", "count");
      const next = (await g("rev-parse", "HEAD")).stdout.trim();
      await g("bundle", "create", "-q", join(work, "next.bundle"), "HEAD");
      await objects.put("bundles/builder-1/next.bundle", readFileSync(join(work, "next.bundle")));
      await expect(pushBundle(git, objects, { repo: "acme/shop", bundleKey: "bundles/builder-1/next.bundle", sha: next, branch: "formica/issue-1", expect: base.sha })).rejects.toThrow();
      expect(() => github.fileOnBranch("acme/shop", "formica/issue-1", "count.txt")).toThrow();
      await pushBundle(git, objects, { repo: "acme/shop", bundleKey: "bundles/builder-1/next.bundle", sha: next, branch: "formica/issue-1", expect: sha });
      expect(github.fileOnBranch("acme/shop", "formica/issue-1", "count.txt")).toBe("count");
      await expect(pushBundle(git, objects, { repo: "acme/shop", bundleKey: "bundles/builder-1/work.bundle", sha, branch: "main" })).rejects.toThrow(/formica\//);
      expect(() => branchName("--upload-pack=x")).toThrow(/Not a branch/);
      await expect(fetchBranch({ ...git, token: () => Promise.resolve("nope") }, objects, "acme/shop", "main", "builder")).rejects.toThrow();
    } finally {
      await github.close();
    }
  });
});

describe("bringing main into a conflicting branch", () => {
  it("merges main into the fetched branch and commits the conflicts with their markers for the builder", async () => {
    // slidev-spot の PR #38 は judge に approve されたが、main と食い違って merge されず、builder は食い違いを知る道が無かった。
    const state = mkdtempSync(join(tmpdir(), "mock-state-"));
    const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", apps: { ghs_builder: "formica-builder[bot]" }, stateDir: state });
    const seed = mkdtempSync(join(tmpdir(), "seed-"));
    writeFileSync(join(seed, "README.md"), "shop\n");
    github.createRepo("acme/shop", seed);
    const server = await github.listen(0);
    const git = { baseUrl: `http://127.0.0.1:${port(server)}`, token: () => Promise.resolve("ghs_builder") };
    const objects = new MemoryObjectStore();
    try {
      const bare = join(state, "git", "acme", "shop.git");
      const work = mkdtempSync(join(tmpdir(), "work-"));
      await run("git", ["clone", "-q", bare, work]);
      const g = (...args: string[]) => run("git", ["-C", work, "-c", "user.name=f", "-c", "user.email=f@x", ...args]);
      await g("checkout", "-qb", "formica/issue-1");
      writeFileSync(join(work, "README.md"), "branch\n");
      await g("commit", "-qam", "branch");
      await g("push", "-q", "origin", "formica/issue-1");
      await g("checkout", "-q", "main");
      writeFileSync(join(work, "README.md"), "main\n");
      writeFileSync(join(work, "other.txt"), "other\n");
      await g("add", "-A");
      await g("commit", "-qm", "main");
      await g("push", "-q", "origin", "main");
      const head = (await g("rev-parse", "formica/issue-1")).stdout.trim();
      const fetched = await fetchBranch(git, objects, "acme/shop", "formica/issue-1", "builder", { merge: "main" });
      expect(fetched.head).toBe(head);
      expect(fetched.sha).not.toBe(head);
      expect(fetched.conflicts).toEqual(["README.md"]);
      const out = mkdtempSync(join(tmpdir(), "out-"));
      writeFileSync(join(out, "base.bundle"), (await objects.get(fetched.bundleKey))!);
      await run("git", ["clone", "-q", join(out, "base.bundle"), join(out, "repo")]);
      expect(readFileSync(join(out, "repo", "README.md"), "utf8")).toMatch(/<<<<<<<[\s\S]*branch[\s\S]*main[\s\S]*>>>>>>>/);
      expect(readFileSync(join(out, "repo", "other.txt"), "utf8")).toBe("other\n");
      // 取り込んだ commit は、もとの head の子なので、PR の branch に force せずに置ける。
      expect((await run("git", ["-C", join(out, "repo"), "merge-base", "--is-ancestor", head, "HEAD"]).then(() => true, () => false))).toBe(true);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe("a push that could not connect", () => {
  it("is told apart from a push that was refused", async () => {
    const { transientPushError } = await import("../src/git-remote.ts");
    expect(transientPushError("error: RPC failed; curl 7 Failed to connect to formica-credentials.formica.svc port 8080")).toBe(true);
    expect(transientPushError("fatal: unable to access: The requested URL returned error: 502")).toBe(true);
    expect(transientPushError("remote: error: GH013: Repository rule violations found")).toBe(false);
    expect(transientPushError("! [rejected] (stale info)")).toBe(false);
    expect(transientPushError("The requested URL returned error: 403")).toBe(false);
  });
});
