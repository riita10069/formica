import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type DocumentReader, type EnvTarget } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { obj } from "@earendil-works/pi-schema";
import { parseRigManifest, type ObjectStore } from "@formica/core";
import { restoreWorktree, type SandboxRouter } from "@formica/sandbox";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { sh } from "./checks.ts";
import { RequestDoc, SandboxDoc, WorktreeDoc } from "./docs.ts";

const run = promisify(execFile);

export interface EnvFactoryOptions {
  readonly router: SandboxRouter;
  readonly objects: ObjectStore;
  readonly sessionId: string;
  /** 役割の既定の mode。planner は light、builder と judge は heavy から始める。 */
  readonly defaultMode: "light" | "heavy";
  readonly labels?: Readonly<Record<string, string>>;
  readonly log?: (message: string) => void;
  /**
   * session の根の会話。依頼と作業ツリーの記録は根の会話にあるので、子の会話が初めて sandbox を取ったときも根から読む。
   * Harness を開いてから根が決まるので、関数で渡す。
   */
  readonly root?: () => EnvTarget["conversationId"] | undefined;
}

/** 会話の doc を読み、無いか空なら session の根の会話から読む。 */
async function readOwnOrRoot<T extends object>(
  read: DocumentReader,
  token: typeof RequestDoc | typeof WorktreeDoc,
  conversationId: EnvTarget["conversationId"],
  options: EnvFactoryOptions,
  context: Context,
): Promise<T | undefined> {
  const own = (await read.snapshot(token as never, conversationId, context)) as T | undefined;
  const empty = own === undefined || ("sha" in own ? own.sha === "" : "data" in own && Object.keys(own.data as object).length === 0);
  if (!empty) return own;
  const root = options.root?.();
  return root === undefined || root === conversationId ? undefined : ((await read.snapshot(token as never, root, context)) as T | undefined);
}

/**
 * Harness の env 関数。会話の SandboxDoc の mode で軽い sandbox と重い sandbox を振り分ける。
 * 新しい重い sandbox を取ったときは、最後に記録した作業ツリーか、依頼に付いてきた土台の bundle を戻し、rig の setup を流す。
 * 重い sandbox の key は session にするので、同じ task の builder の run は同じ sandbox を使い、judge は別の sandbox を使う。
 */
export function createEnvFactory(options: EnvFactoryOptions) {
  const seeded = new Set<string>();
  return async (target: EnvTarget, context: Context): Promise<ExecutionEnv> => {
    const mode = (await target.read.snapshot(SandboxDoc, target.conversationId, context))?.mode ?? options.defaultMode;
    if (mode === "light") {
      const key = `${options.sessionId}:${target.conversationId}`;
      const env = options.router.light(key);
      if (!seeded.has(key)) {
        const request = (await readOwnOrRoot<{ data: Record<string, unknown> }>(target.read, RequestDoc, target.conversationId, options, context))?.data ?? {};
        const base = request.base as { sha?: string; bundleKey?: string } | undefined;
        if (base?.sha !== undefined && base.bundleKey !== undefined) {
          await seedLight(env, options.objects, { sha: base.sha, bundleKey: base.bundleKey }, context);
          seeded.add(key);
        }
      }
      return env;
    }
    // 製品の toolchain と周りの部品は、固定層の rig が選んだ pool の雛形が持つ。rig が無ければ役割の既定の pool から取る。
    const request = (await readOwnOrRoot<{ data: Record<string, unknown> }>(target.read, RequestDoc, target.conversationId, options, context))?.data ?? {};
    const pool = (request.rig as { pool?: unknown } | undefined)?.pool;
    const { env } = await options.router.heavy(options.sessionId, options.labels, (fresh) => prepare(fresh, target.read, target.conversationId, options, context), typeof pool === "string" ? pool : undefined);
    return env;
  };
}

async function prepare(
  env: ExecutionEnv,
  read: DocumentReader,
  conversationId: EnvTarget["conversationId"],
  options: EnvFactoryOptions,
  context: Context,
): Promise<void> {
  const worktree = await readOwnOrRoot<{ sha: string; bundleKey: string }>(read, WorktreeDoc, conversationId, options, context);
  const request = (await readOwnOrRoot<{ data: Record<string, unknown> }>(read, RequestDoc, conversationId, options, context))?.data ?? {};
  const base = request.base as { sha?: string; bundleKey?: string } | undefined;
  const snapshot =
    worktree !== undefined && worktree.sha !== ""
      ? { sha: worktree.sha, bundleKey: worktree.bundleKey }
      : base?.sha !== undefined && base.bundleKey !== undefined
        ? { sha: base.sha, bundleKey: base.bundleKey }
        : undefined;
  if (snapshot === undefined) return;
  const restored = await restoreWorktree(env, options.objects, snapshot, env.cwd, context);
  options.log?.(`worktree ${snapshot.sha} ${restored} in a new sandbox`);
  if (request.rig === undefined) return;
  for (const command of parseRigManifest(request.rig).setup) {
    const result = await sh(env, command, context);
    if (result.exitCode === 0) continue;
    // setup が通らなくても sandbox は使えるようにする。setup が呼ぶものを作るのがその Issue の仕事のこともあり、たとえば
    // 空のリポジトリに最初の Makefile を足す Issue では make deps が通らない。投げるとどの道具も同じ失敗を返し、builder は
    // Makefile を書くことすらできなかった。失敗は残し、続きの setup は流さない。rig の checks が同じ問題を verify で知らせる。
    options.log?.(`rig setup failed: ${command}; the sandbox is kept so the work can fix what setup needs\n${result.output.slice(-2000)}`);
    await sh(env, `mkdir -p .git && printf '%s\n' ${shellQuote(`rig setup failed: ${command}`)} ${shellQuote(result.output.slice(-2000))} > .git/formica-rig-setup.log`, context).catch(() => undefined);
    return;
  }
}

const shellQuote = (value: string) => `'${value.replace(/'/g, "'\\''")}'`;

/** 軽い sandbox に中身を置くファイルの大きさの上限。これより大きいファイルは、置き換えの印だけを置く。 */
export const LIGHT_MAX_BLOB_BYTES = 16 * 1024 * 1024;

/**
 * 軽い sandbox に、土台の commit のファイルを置く。just-bash には git が無いので、harness の側で bundle から取り出して
 * メモリの上に書く。bundle を読むだけで、リポジトリの中のプログラムは動かさない。
 */
export async function seedLight(
  env: ExecutionEnv,
  objects: ObjectStore,
  snapshot: { readonly sha: string; readonly bundleKey: string },
  context: Context,
  maxBlobBytes: number = LIGHT_MAX_BLOB_BYTES,
): Promise<number> {
  const bundle = await objects.get(snapshot.bundleKey);
  if (bundle === undefined) throw new Error(`Worktree bundle ${snapshot.bundleKey} is missing`);
  const dir = await mkdtemp(join(tmpdir(), "formica-seed-"));
  try {
    await writeFile(join(dir, "repo.bundle"), bundle);
    // hook も filter も動かさないよう、設定を空にして取り出す。
    const git = (...args: string[]) =>
      run("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd: dir, env: { PATH: process.env.PATH ?? "", HOME: dir } });
    await git("init", "-q", "work");
    await run("git", ["-C", join(dir, "work"), "fetch", "-q", join(dir, "repo.bundle"), snapshot.sha], { env: { PATH: process.env.PATH ?? "", HOME: dir } });
    // 種類と大きさを付けて読む。submodule の項目は commit を指し、中身の blob が bundle に無いので飛ばす。
    const listed = await run("git", ["-C", join(dir, "work"), "ls-tree", "-r", "-z", "-l", snapshot.sha], { maxBuffer: 64 * 1024 * 1024 });
    let count = 0;
    for (const item of listed.stdout.split("\0").filter((p) => p !== "")) {
      const match = /^(\d+) (\w+) ([0-9a-f]+) +(-|\d+)\t([\s\S]+)$/.exec(item);
      if (match === null) continue;
      const [, , type, object, size, path] = match as unknown as [string, string, string, string, string, string];
      if (type !== "blob") continue;
      // メモリの上の sandbox に大きな fixture を丸ごと置かない。置き換えの印を書き、要れば重い sandbox で読ませる。
      const content =
        Number(size) > maxBlobBytes
          ? new TextEncoder().encode(`[formica: this file is ${size} bytes, too large for the light sandbox. Call provision to read it.]\n`)
          : new Uint8Array((await run("git", ["-C", join(dir, "work"), "cat-file", "blob", object], { encoding: "buffer", maxBuffer: maxBlobBytes + 1024 })).stdout);
      const written = await env.writeFile(path, content, context);
      if (!written.ok) throw written.error;
      count++;
    }
    return count;
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** provision の extension。本物の toolchain が要るときに、この会話のツールを重い sandbox に切り替える。 */
export const ProvisionExtension = defineExtension({
  name: "formica.provision",
  tools: [
    defineTool({
      name: "provision",
      description:
        "Switch this conversation's tools to a heavy sandbox with the product's real toolchain. Use it before building or running tests.",
      // どの pool から取るかは Agent の YAML の sandbox.pool で決まる。モデルには選ばせない。
      parameters: obj({}),
      execute: async (_args, api, context) => {
        await api.commit(async (tx) => {
          (await tx.doc(SandboxDoc, api.conversationId)).mode = "heavy";
        }, context);
        return { output: [{ type: "text", text: "Tools now run in a heavy sandbox from the next call." }] };
      },
    }),
  ],
});
