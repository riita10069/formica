import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ObjectStore } from "@formica/core";
import { commitSha } from "@formica/sandbox";

const run = promisify(execFile);

/** 役割の GitHub App で git を使う接続。トークンは harness の側だけが持ち、sandbox には入れない。 */
export interface GitRemote {
  readonly baseUrl: string;
  readonly token: () => Promise<string>;
}

/** git の引数として読まれない branch の名前か。builder の sandbox から来る名前を、option や別の ref として読ませない。 */
export function branchName(name: string): string {
  if (!/^[A-Za-z0-9._/-]{1,200}$/.test(name) || name.startsWith("-") || name.includes("..") || name.endsWith("/")) throw new Error(`Not a branch name: ${name.slice(0, 80)}`);
  return name;
}

/** git に渡すトークンは環境変数の設定にする。ps に出る引数にも、ディスクの設定にも残さない。 */
async function gitEnv(git: GitRemote, home: string): Promise<NodeJS.ProcessEnv> {
  const token = await git.token();
  return {
    PATH: process.env.PATH ?? "",
    HOME: home,
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "http.extraHeader",
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString("base64")}`,
    GIT_CONFIG_KEY_1: "core.hooksPath",
    GIT_CONFIG_VALUE_1: "/dev/null",
  };
}

const remote = (git: GitRemote, repo: string) => {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new Error(`Not a repository: ${repo.slice(0, 80)}`);
  return `${git.baseUrl.replace(/\/$/, "")}/${repo}.git`;
};

/**
 * branch の先頭を、役割の App で clone して git bundle にし、オブジェクトストアに置く。sandbox はこの bundle から作業ツリーを
 * 作るので、sandbox が GitHub に出ることもトークンを持つこともない。置き場は取った役割ごとに分ける。builder が judge の置き場に
 * 先に bundle を置き、PR とは別のコードを judge に採点させることができないようにする。
 */
/**
 * merge を渡すと、取った branch にその branch を取り込んだ commit を作って返す。食い違ったファイルは印を残したまま commit し、
 * conflicts に名前を返す。builder はその印を解いて確かめ直す。head は取り込む前の branch の head。
 */
export async function fetchBranch(
  git: GitRemote,
  objects: ObjectStore,
  repo: string,
  branch: string,
  role: string,
  options: { readonly merge?: string } = {},
): Promise<{ sha: string; bundleKey: string; head: string; conflicts: string[] }> {
  if (!/^[a-z]+$/.test(role)) throw new Error(`Not a role: ${role.slice(0, 40)}`);
  const dir = await mkdtemp(join(tmpdir(), "formica-fetch-"));
  try {
    const env = await gitEnv(git, dir);
    const repoDir = join(dir, "repo");
    await run("git", ["clone", "-q", "--branch", branchName(branch), remote(git, repo), repoDir], { env });
    const head = commitSha((await run("git", ["-C", repoDir, "rev-parse", "HEAD"], { env })).stdout.trim());
    let conflicts: string[] = [];
    if (options.merge !== undefined) {
      const who = ["-c", "user.name=formica", "-c", "user.email=formica@users.noreply.github.com", "-c", "core.hooksPath=/dev/null"];
      const merged = await run("git", ["-C", repoDir, ...who, "merge", "--no-ff", "--no-edit", `origin/${branchName(options.merge)}`], { env }).then(
        () => true,
        () => false,
      );
      if (!merged) {
        conflicts = (await run("git", ["-C", repoDir, "diff", "--name-only", "--diff-filter=U"], { env })).stdout.split("\n").filter((f) => f !== "");
        await run("git", ["-C", repoDir, "add", "-A"], { env });
        await run("git", ["-C", repoDir, ...who, "commit", "-q", "--no-verify", "-m", `Merge ${options.merge} into ${branch}; conflicts left for the builder: ${conflicts.join(", ").slice(0, 400)}`], { env });
      }
    }
    const sha = commitSha((await run("git", ["-C", repoDir, "rev-parse", "HEAD"], { env })).stdout.trim());
    await run("git", ["-C", repoDir, "bundle", "create", "-q", join(dir, "base.bundle"), "HEAD", branch], { env });
    const bundleKey = `bases/${role}/${repo}/${sha}.bundle`;
    await objects.put(bundleKey, await readFile(join(dir, "base.bundle")));
    return { sha, bundleKey, head, conflicts };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * sandbox が残した git bundle の commit を、役割の App で branch に push する。push できる branch は formica/ の下だけ。
 * 同じ branch の前の push は置き換える。main に push できないことは GitHub の ruleset でも守る。
 */
export async function pushBundle(git: GitRemote, objects: ObjectStore, push: { readonly repo: string; readonly bundleKey: string; readonly sha: string; readonly branch: string; readonly expect?: string }): Promise<void> {
  if (!branchName(push.branch).startsWith("formica/")) throw new Error("formica only pushes branches under formica/");
  const sha = commitSha(push.sha);
  const bundle = await objects.get(push.bundleKey);
  if (bundle === undefined) throw new Error(`bundle ${push.bundleKey} is missing`);
  const dir = await mkdtemp(join(tmpdir(), "formica-push-"));
  try {
    const env = await gitEnv(git, dir);
    await writeFile(join(dir, "work.bundle"), bundle);
    await run("git", ["init", "-q", join(dir, "repo")], { env });
    await run("git", ["-C", join(dir, "repo"), "fetch", "-q", join(dir, "work.bundle"), sha], { env });
    // 続きから作ったときは、作り始めた head のままの branch だけを置き換える。作業の間にほかの人が積んだ commit を、黙って消さない。
    const force = push.expect === undefined ? "--force" : `--force-with-lease=refs/heads/${push.branch}:${commitSha(push.expect)}`;
    // 認証の proxy や GitHub に一時的につながらなければ、少し待って送り直す。#11 の release の push は、proxy が落ちた一瞬に
    // 当たって、六件を通した作業の最後で終わった (formica#14)。断られた push は送り直さない。
    for (let attempt = 0; ; attempt++) {
      const failed = await run("git", ["-C", join(dir, "repo"), "push", "-q", force, remote(git, push.repo), `${sha}:refs/heads/${push.branch}`], { env }).then(
        () => undefined,
        (error: unknown) => (error instanceof Error ? error : new Error(String(error))),
      );
      if (failed === undefined) break;
      if (attempt < PUSH_RETRIES && transientPushError(failed.message)) {
        await new Promise((resolve) => setTimeout(resolve, 5_000 * 2 ** attempt));
        continue;
      }
      throw new Error(`${explainPushRefusal(failed.message)}${failed.message}`, { cause: failed });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * builder が動かした証拠を、PR とは別の formica/evidence-issue-<番号> の branch に commit して push する。branch は Issue ごとに一つで、push した
 * head ごとに一つの dir を足していく。PR の branch に混ぜると、スクショと動画が製品のコードとして merge される。前の commit の上に
 * 積み、force では push しない。ほかの push と重なって断られたら、取り直して一度だけやり直す。
 */
export async function pushEvidence(
  git: GitRemote,
  objects: ObjectStore,
  push: { readonly repo: string; readonly branch: string; readonly dir: string; readonly files: readonly { readonly name: string; readonly key: string }[]; readonly readme: string; readonly message: string },
): Promise<string> {
  // GitHub の ruleset は refs/heads/formica/** を formica/ の一階層の名前にしか当てず、formica/evidence/issue-5 は App が作れない。
  // 証拠の branch は formica/evidence-<名前> の一階層にする。
  if (!/^formica\/evidence-[A-Za-z0-9._-]+$/.test(branchName(push.branch))) throw new Error("evidence goes only to branches named formica/evidence-<name>");
  if (!/^[A-Za-z0-9._-]{1,80}$/.test(push.dir) || push.dir.startsWith(".")) throw new Error(`Not an evidence directory: ${push.dir.slice(0, 80)}`);
  for (const file of push.files) if (!/^[A-Za-z0-9._-]{1,120}$/.test(file.name) || file.name.startsWith(".")) throw new Error(`Not an evidence file name: ${file.name.slice(0, 80)}`);
  const dir = await mkdtemp(join(tmpdir(), "formica-evidence-"));
  try {
    const env = await gitEnv(git, dir);
    const repo = join(dir, "repo");
    const g = (...args: string[]) => run("git", ["-C", repo, ...args], { env });
    await run("git", ["init", "-q", repo], { env });
    const attempt = async (): Promise<string> => {
      // 前の証拠の上に積む。branch がまだ無ければ、製品の履歴を持たない orphan の commit から始める。
      const fetched = await g("fetch", "-q", "--depth=1", remote(git, push.repo), `refs/heads/${push.branch}`).then(
        () => true,
        () => false,
      );
      if (fetched) await g("checkout", "-q", "--force", "--detach", "FETCH_HEAD");
      else await g("checkout", "-q", "--orphan", `evidence-${Date.now()}`);
      await rm(join(repo, push.dir), { recursive: true, force: true });
      await mkdir(join(repo, push.dir), { recursive: true });
      for (const file of push.files) {
        const body = await objects.get(file.key);
        if (body !== undefined) await writeFile(join(repo, push.dir, file.name), body);
      }
      await writeFile(join(repo, push.dir, "README.md"), push.readme);
      await g("add", "-A", "--", push.dir);
      await g("-c", "user.name=formica", "-c", "user.email=formica@users.noreply.github.com", "commit", "-q", "--allow-empty", "-m", push.message);
      const sha = commitSha((await g("rev-parse", "HEAD")).stdout.trim());
      await g("push", "-q", remote(git, push.repo), `${sha}:refs/heads/${push.branch}`);
      return sha;
    };
    return await attempt().catch(async (error: unknown) => {
      if (!/rejected|fetch first|non-fast-forward/i.test(String(error))) throw error;
      return attempt();
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** GitHub が push を断った理由のうち、人が設定を変えないと通らないものを、何を変えればよいかの一文にする。 */
export function explainPushRefusal(message: string): string {
  const workflow = /create or update workflow `([^`]+)`/.exec(message);
  if (workflow !== null) {
    return `GitHub refused the push because the builder's GitHub App has no "workflows" permission, and the branch changes ${workflow[1]}. Retrying will not help. A human has to either grant the App "Workflows: write", or add that workflow file themselves and let the builder build on top of it.\n`;
  }
  if (/\bGH013\b/.test(message)) return "GitHub refused the push under a repository ruleset. Retrying will not help until a human changes the ruleset or the branch.\n";
  return "";
}

const PUSH_RETRIES = 3;

/** つながらなかっただけの push の失敗か。ref を断られた、権限が無い、古い lease のような答えは含めない。 */
export function transientPushError(message: string): boolean {
  if (/\bGH013\b|rejected|stale info|refusing|403|denied/i.test(message)) return false;
  return /Failed to connect|Could not resolve host|Connection (?:reset|refused)|RPC failed|Empty reply from server|\b50[234]\b|timed out|early EOF/i.test(message);
}
