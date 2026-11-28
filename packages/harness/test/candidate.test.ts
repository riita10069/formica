import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, realpath, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { MemoryObjectStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { prepareCandidate } from "../src/loops/candidate.ts";

const run = promisify(execFile);

async function setup(lockInCandidate: string, migrationsInCandidate = "export const MIGRATIONS = [];\n") {
  const root = await mkdtemp(join(tmpdir(), "candidate-test-"));
  // 今のイメージの /app に当たるもの。外の依存は .pnpm の store にあり、package の node_modules は相対の symlink で指す。
  const app = join(root, "app");
  await mkdir(join(app, "node_modules/.pnpm/left-pad/node_modules/left-pad"), { recursive: true });
  await writeFile(join(app, "node_modules/.pnpm/left-pad/node_modules/left-pad/index.js"), "module.exports = 1;\n");
  await mkdir(join(app, "packages/harness/node_modules"), { recursive: true });
  await writeFile(join(app, "packages/harness/package.json"), "{}\n");
  await symlink("../../../node_modules/.pnpm/left-pad/node_modules/left-pad", join(app, "packages/harness/node_modules/left-pad"));
  await writeFile(join(app, "pnpm-lock.yaml"), "lockfileVersion: '9.0'\n");
  await mkdir(join(app, "packages/storage-postgres/src"), { recursive: true });
  await writeFile(join(app, "packages/storage-postgres/src/migrations.ts"), "export const MIGRATIONS = [];\n");
  // 依存の無い package には node_modules が無い。
  await mkdir(join(app, "packages/core"), { recursive: true });
  await writeFile(join(app, "packages/core/package.json"), "{}\n");
  // Meta が提案した commit。
  const src = join(root, "src");
  await mkdir(join(src, "packages/harness/src"), { recursive: true });
  await writeFile(join(src, "packages/harness/package.json"), "{}\n");
  await mkdir(join(src, "packages/core"), { recursive: true });
  await writeFile(join(src, "packages/core/package.json"), "{}\n");
  await writeFile(join(src, "packages/harness/src/main.ts"), "export const improved = true;\n");
  await writeFile(join(src, "pnpm-lock.yaml"), lockInCandidate);
  await mkdir(join(src, "packages/storage-postgres/src"), { recursive: true });
  await writeFile(join(src, "packages/storage-postgres/src/migrations.ts"), migrationsInCandidate);
  const git = (...args: string[]) => run("git", ["-C", src, "-c", "user.name=m", "-c", "user.email=m@m", ...args]);
  await git("init", "-q");
  await git("add", "-A");
  await git("commit", "-qm", "improve");
  const sha = (await git("rev-parse", "HEAD")).stdout.trim();
  await git("bundle", "create", "-q", join(root, "c.bundle"), "HEAD");
  const objects = new MemoryObjectStore();
  await objects.put("bundles/meta/c.bundle", await readFile(join(root, "c.bundle")));
  return { root, app, sha, objects };
}

describe("prepareCandidate", () => {
  it("checks out the proposed commit and borrows the image's dependencies", async () => {
    const { root, app, sha, objects } = await setup("lockfileVersion: '9.0'\n");
    const dir = await prepareCandidate({ objects, bundleKey: "bundles/meta/c.bundle", sha, appDir: app, workDir: root });
    expect(await readFile(join(dir, "packages/harness/src/main.ts"), "utf8")).toContain("improved");
    expect(await realpath(join(dir, "packages/harness/node_modules/left-pad"))).toBe(await realpath(join(app, "node_modules/.pnpm/left-pad/node_modules/left-pad")));
  });

  it("refuses a commit that changes the dependencies, and anything that is not a SHA", async () => {
    const { root, app, sha, objects } = await setup("lockfileVersion: '9.0'\nimporters: {}\n");
    await expect(prepareCandidate({ objects, bundleKey: "bundles/meta/c.bundle", sha, appDir: app, workDir: root })).rejects.toThrow(/changes its dependencies/);
    await expect(prepareCandidate({ objects, bundleKey: "bundles/meta/c.bundle", sha: "main", appDir: app, workDir: root })).rejects.toThrow(/Not a commit SHA/);
  });

  it("refuses a commit that changes the database schema", async () => {
    const { root, app, sha, objects } = await setup("lockfileVersion: '9.0'\n", "export const MIGRATIONS = [{ version: 99 }];\n");
    await expect(prepareCandidate({ objects, bundleKey: "bundles/meta/c.bundle", sha, appDir: app, workDir: root })).rejects.toThrow(/database schema/);
  });
});
