import type { Context } from "@earendil-works/chord/context";
import { defineExtension, defineTool, type DocumentReader, type EnvTarget } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { obj, opt, str } from "@earendil-works/pi-schema";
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
        const request = (await target.read.snapshot(RequestDoc, target.conversationId, context))?.data ?? {};
        const base = request.base as { sha?: string; bundleKey?: string } | undefined;
        if (base?.sha !== undefined && base.bundleKey !== undefined) {
          await seedLight(env, options.objects, { sha: base.sha, bundleKey: base.bundleKey }, context);
          seeded.add(key);
        }
      }
      return env;
    }
    const { env, fresh } = await options.router.heavy(options.sessionId, options.labels);
    if (fresh) await prepare(env, target.read, target.conversationId, options, context);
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
  const worktree = await read.snapshot(WorktreeDoc, conversationId, context);
  const request = (await read.snapshot(RequestDoc, conversationId, context))?.data ?? {};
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
    if (result.exitCode !== 0) throw new Error(`rig setup failed: ${command}\n${result.output.slice(-2000)}`);
  }
}

/**
 * 軽い sandbox に、土台の commit のファイルを置く。just-bash には git が無いので、harness の側で bundle から取り出して
 * メモリの上に書く。bundle を読むだけで、リポジトリの中のプログラムは動かさない。
 */
export async function seedLight(
  env: ExecutionEnv,
  objects: ObjectStore,
  snapshot: { readonly sha: string; readonly bundleKey: string },
  context: Context,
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
    const listed = await run("git", ["-C", join(dir, "work"), "ls-tree", "-r", "-z", "--name-only", snapshot.sha], { maxBuffer: 64 * 1024 * 1024 });
    let count = 0;
    for (const path of listed.stdout.split("\0").filter((p) => p !== "")) {
      const blob = await run("git", ["-C", join(dir, "work"), "show", `${snapshot.sha}:${path}`], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
      const written = await env.writeFile(path, new Uint8Array(blob.stdout), context);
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
      parameters: obj({ pool: opt(str()) }),
      execute: async (args, api, context) => {
        await api.commit(async (tx) => {
          const doc = await tx.doc(SandboxDoc, api.conversationId);
          doc.mode = "heavy";
          if (args.pool !== undefined) doc.pool = args.pool;
        }, context);
        return { output: [{ type: "text", text: "Tools now run in a heavy sandbox from the next call." }] };
      },
    }),
  ],
});
