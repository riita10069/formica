import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { ObjectStore } from "@formica/core";

/** オブジェクトストアに置いた作業ツリー。sha を Pi Durable の document に記録し、EBS が消えても戻せるようにする。 */
export interface WorktreeSnapshot {
  readonly sha: string;
  readonly bundleKey: string;
  /** 最後に通った tag。ビルドが壊れていたらここに戻してやり直す。 */
  readonly tag?: string;
}

async function run(env: ExecutionEnv, argv: readonly string[], cwd: string, context: Context): Promise<string> {
  let output = "";
  const result = await env.exec(argv, { cwd, onOutput: (text) => (output += text) }, context);
  if (!result.ok) throw result.error;
  if (result.value.exitCode !== 0) throw new Error(`${argv.join(" ")} failed (${result.value.exitCode}): ${output}`);
  return output.trim();
}

/**
 * commit の SHA の形だけを通す。sandbox の中の git の出力は builder のコードが変えられるので、そのまま置き場の key や
 * path や publisher の git の引数に使うと、別の置き場を書き換えたり、git に option を渡したりできる。
 */
export function commitSha(value: string): string {
  const sha = value.trim();
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) throw new Error(`Not a commit SHA: ${sha.slice(0, 80)}`);
  return sha;
}

/**
 * sandbox の作業ツリーを git bundle にしてオブジェクトストアに置く。bundle は sandbox の中で作り、
 * harness は env 越しにバイト列を読むだけなので、sandbox に認証情報を渡さずに済む。
 */
export async function snapshotWorktree(
  env: ExecutionEnv,
  objects: ObjectStore,
  options: { readonly workdir: string; readonly prefix: string; readonly tag?: string },
  context: Context,
): Promise<WorktreeSnapshot> {
  const sha = commitSha(await run(env, ["git", "rev-parse", "HEAD"], options.workdir, context));
  // 同じ commit を二つの sandbox が同時に包んでも、/tmp を共有する手元の daemon で互いの bundle を消さないよう、名前に乱数を入れる。
  const path = `/tmp/formica-${sha}-${randomUUID()}.bundle`;
  await run(env, ["git", "bundle", "create", path, "--all"], options.workdir, context);
  const bytes = await env.readBinaryFile(path, context);
  if (!bytes.ok) throw bytes.error;
  const bundleKey = `${options.prefix}/${sha}.bundle`;
  await objects.put(bundleKey, bytes.value);
  await env.remove(path, { force: true }, context);
  return { sha, bundleKey, ...(options.tag === undefined ? {} : { tag: options.tag }) };
}

/** 新しい sandbox に作業ツリーを戻す。既に同じ commit があれば何もしない。 */
export async function restoreWorktree(
  env: ExecutionEnv,
  objects: ObjectStore,
  snapshot: WorktreeSnapshot,
  workdir: string,
  context: Context,
): Promise<"restored" | "present"> {
  commitSha(snapshot.sha);
  const head = await env.exec(["git", "-C", workdir, "rev-parse", "HEAD"], undefined, context);
  if (head.ok && head.value.exitCode === 0) {
    let current = "";
    await env.exec(["git", "-C", workdir, "rev-parse", "HEAD"], { onOutput: (text) => (current += text) }, context);
    if (current.trim() === snapshot.sha) return "present";
    // 眠らせて戻した sandbox では、最後の snapshot のあとに run の途中で commit した作業が残っている。snapshot の commit が
    // 今の HEAD の祖先なら、その作業を消して古い bundle に戻さない。
    const ancestor = await env.exec(["git", "-C", workdir, "merge-base", "--is-ancestor", snapshot.sha, "HEAD"], undefined, context);
    if (ancestor.ok && ancestor.value.exitCode === 0) return "present";
  }
  const bundle = await objects.get(snapshot.bundleKey);
  if (bundle === undefined) throw new Error(`Worktree bundle ${snapshot.bundleKey} is missing`);
  const path = `/tmp/formica-restore-${snapshot.sha}-${randomUUID()}.bundle`;
  const written = await env.writeFile(path, bundle, context);
  if (!written.ok) throw written.error;
  // 作業領域は PVC の mount point のことがあり、ディレクトリそのものは消せない。中身だけを消し、空のディレクトリに clone する。
  await run(env, ["sh", "-c", 'mkdir -p "$1" && find "$1" -mindepth 1 -maxdepth 1 -exec rm -rf {} +', "sh", workdir], "/", context);
  await run(env, ["git", "clone", "--quiet", path, workdir], "/", context);
  await run(env, ["git", "checkout", "--quiet", "--detach", snapshot.sha], workdir, context);
  await env.remove(path, { force: true }, context);
  return "restored";
}
