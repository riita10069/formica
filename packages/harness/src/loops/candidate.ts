import { execFile } from "node:child_process";
import { cp, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ObjectStore } from "@formica/core";

const run = promisify(execFile);

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  );

/**
 * Meta が提案した commit の formica を、今のイメージの依存のまま動かせる形に取り出す。
 * PR の commit ごとにイメージを作らずに済むよう、イメージの node_modules をそのまま借り、ソースだけを commit のものに替える。
 * 依存が変わった commit は、借りた node_modules では正しく動かないので拒む。依存の変更は人間がイメージを作り直してから試す。
 * イメージは TypeScript をそのまま node で動かすので、取り出したソースはビルドせずに動く。
 */
export async function prepareCandidate(options: {
  readonly objects: ObjectStore;
  readonly bundleKey: string;
  readonly sha: string;
  /** 今のイメージの formica の置き場。 */
  readonly appDir: string;
  /** 取り出し先を作る親。Pod では書き込める一時ディレクトリ。 */
  readonly workDir: string;
}): Promise<string> {
  if (!/^[0-9a-f]{40}$/.test(options.sha)) throw new Error(`Not a commit SHA: ${options.sha}`);
  const bundle = await options.objects.get(options.bundleKey);
  if (bundle === undefined) throw new Error(`The bundle ${options.bundleKey} is missing`);
  const scratch = await mkdtemp(join(options.workDir, "formica-candidate-"));
  const bundlePath = join(scratch, "candidate.bundle");
  const dir = join(scratch, "formica");
  await writeFile(bundlePath, bundle);
  await run("git", ["clone", "--quiet", "--no-checkout", bundlePath, dir]);
  await run("git", ["-C", dir, "checkout", "--quiet", "--detach", options.sha]);
  const head = (await run("git", ["-C", dir, "rev-parse", "HEAD"])).stdout.trim();
  if (head !== options.sha) throw new Error(`The bundle checked out ${head}, not ${options.sha}`);
  await rm(bundlePath, { force: true });

  // データベースの形を変える commit は、評価の schema の上では流せない。候補の利用者は表を作り替えられないので、
  // 依存の変更と同じく、人間がイメージを作ってから試す。
  const migrations = "packages/storage-postgres/src/migrations.ts";
  const ours = await readFile(join(options.appDir, migrations)).catch(() => undefined);
  const theirs = await readFile(join(dir, migrations)).catch(() => undefined);
  if (ours === undefined || theirs === undefined || !ours.equals(theirs)) {
    throw new Error("The candidate changes the database schema; a human must build an image for it before it can be replayed");
  }
  const lock = await readFile(join(options.appDir, "pnpm-lock.yaml"));
  const candidateLock = await readFile(join(dir, "pnpm-lock.yaml")).catch(() => undefined);
  if (candidateLock === undefined || !lock.equals(candidateLock)) {
    throw new Error("The candidate changes its dependencies; a human must build an image for it before it can be replayed");
  }
  // 外の依存は、イメージの node_modules をそのまま指す。workspace の package の node_modules は、pnpm が相対の symlink で
  // 作っているので、そのまま写せば、外の依存はイメージの store を、workspace の依存は取り出したソースを指す。
  await symlink(join(options.appDir, "node_modules"), join(dir, "node_modules"));
  for (const name of await readdir(join(dir, "packages"))) {
    const from = join(options.appDir, "packages", name, "node_modules");
    if (!(await exists(join(dir, "packages", name, "package.json")))) continue;
    if (!(await exists(join(options.appDir, "packages", name, "package.json")))) throw new Error(`The candidate adds the package ${name}; a human must build an image for it first`);
    // 依存の無い package には pnpm が node_modules を作らない。lockfile が同じなので、候補の側にも要らない。
    if (!(await exists(from))) continue;
    await cp(from, join(dir, "packages", name, "node_modules"), { recursive: true, verbatimSymlinks: true });
  }
  return dir;
}
