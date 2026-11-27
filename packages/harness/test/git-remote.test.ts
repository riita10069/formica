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
