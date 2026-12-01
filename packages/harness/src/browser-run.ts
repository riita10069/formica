import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { BrowserStep, RigManifest } from "@formica/core";
import { BROWSER_CLI_IMAGE, BROWSER_CLI_LOCAL, browserDir, type BrowserReply } from "@formica/sandbox";
import { sh, tail } from "./checks.ts";

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** ブラウザが開く製品の URL と、loopback のほかに開いてよい host。rig の browser の probe から決める。 */
export interface BrowserTarget {
  readonly base: string;
  readonly hosts: readonly string[];
  /** 同じ作業ツリーのほかのブラウザと分ける名前。subagent の子の会話が、自分のブラウザで歩くのに使う。 */
  readonly scope?: string;
  /** 画面の動きを動画に録るか。builder が PR に動くところを残すのに使う。judge は録らない。 */
  readonly video?: boolean;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "::1"]);

export function browserTarget(rig: Pick<RigManifest, "probes">, base?: string): BrowserTarget {
  const urls = rig.probes.flatMap((p) => (p.kind === "browser" || p.kind === "http" ? [p.baseUrl] : []));
  const hosts = [...new Set(urls.map((u) => new URL(u).hostname.replace(/^\[|\]$/g, "")).filter((h) => !LOOPBACK.has(h)))];
  const first = rig.probes.find((p) => p.kind === "browser") ?? rig.probes.find((p) => p.kind === "http");
  return { base: base ?? (first !== undefined && "baseUrl" in first ? first.baseUrl : "http://127.0.0.1:3000"), hosts };
}

/**
 * sandbox の中のブラウザに一つの操作を送る。cli は sandbox のイメージに置いたものを使い、無ければ手元の sandbox のための
 * このリポジトリの cli を使う。ブラウザが答えなければ、誤りの答えとして返す。
 */
export async function browse(env: ExecutionEnv, step: BrowserStep, target: BrowserTarget, context: Context): Promise<BrowserReply> {
  // 状態の置き場は harness が env.cwd から決めて渡す。cli が shell の cwd から決めると、symlink を辿った path になり、
  // record_exploration が探すスクショの置き場と食い違う。
  const vars = `FORMICA_BROWSER_DIR=${quote(browserDir(env.cwd, target.scope))} FORMICA_BROWSER_BASE=${quote(target.base)} FORMICA_BROWSER_HOSTS=${quote(target.hosts.join(","))}${target.video === true ? " FORMICA_BROWSER_VIDEO=1" : ""}`;
  const command = `c=${BROWSER_CLI_IMAGE}; [ -f "$c" ] || c=${quote(BROWSER_CLI_LOCAL)}; ${vars} node "$c" ${quote(JSON.stringify(step))}`;
  const result = await sh(env, command, context, undefined, 120);
  const line = result.output.trim().split("\n").at(-1) ?? "";
  try {
    return JSON.parse(line) as BrowserReply;
  } catch {
    return { ok: false, error: `the browser did not answer: ${tail(result.output, 600)}`, problems: { console: [], errors: [], failedRequests: [] } };
  }
}

/** 答えを、モデルが次の操作を選べる文章にする。 */
export function describeReply(reply: BrowserReply): string {
  const lines: string[] = [];
  if (!reply.ok) lines.push(`The action failed: ${reply.error ?? "unknown error"}`);
  if (reply.page !== undefined) {
    lines.push(`Page: ${reply.page.title || "(no title)"} ${reply.page.url}`);
    if (reply.page.elements.length > 0) {
      lines.push("Elements (use ref to act on one):");
      for (const e of reply.page.elements) {
        lines.push(`  [${e.ref}] ${e.role ?? e.tag}${e.type !== undefined && e.type !== e.tag ? `(${e.type})` : ""} "${e.name}"${e.value === undefined ? "" : ` value="${e.value}"`}${e.disabled === true ? " disabled" : ""}`);
      }
    }
    lines.push("Text:", tail(reply.page.text, 3000));
  }
  const { console: logs, errors, failedRequests } = reply.problems;
  if (errors.length > 0) lines.push(`Page errors: ${errors.join(" | ")}`);
  if (logs.length > 0) lines.push(`Console: ${logs.join(" | ")}`);
  if (failedRequests.length > 0) lines.push(`Failed requests: ${failedRequests.join(" | ")}`);
  if (reply.screenshot !== undefined) lines.push(`Screenshot saved at ${reply.screenshot}`);
  return lines.join("\n");
}

/** sandbox の中のスクショを読む。モデルに画像として返し、証拠として置き場に残すため。 */
export async function readScreenshot(env: ExecutionEnv, path: string, context: Context): Promise<Uint8Array | undefined> {
  const read = await env.readBinaryFile(path, context).catch(() => undefined);
  return read?.ok === true ? read.value : undefined;
}

/** 誤りの数。browser の手順は、ページの例外と console の誤りと落ちた要求があれば疑う。 */
export const problemCount = (reply: BrowserReply): number => reply.problems.errors.length + reply.problems.console.filter((c) => c.startsWith("error")).length + reply.problems.failedRequests.length;

/**
 * browser の probe の一回。path を開き、操作を順に流し、最初に落ちた操作で止まる。終わりに screenshot の名前があれば撮る。
 * exitCode は操作がすべて通れば 0、output は終わりのページの文章と、途中に出た誤り。
 */
export async function runBrowserProbe(
  env: ExecutionEnv,
  target: BrowserTarget,
  path: string,
  actions: readonly BrowserStep[],
  context: Context,
  screenshot?: string,
): Promise<{ exitCode: number; output: string; problems: number; screenshot?: string }> {
  const steps: BrowserStep[] = [{ action: "open", url: path }, ...actions, ...(screenshot === undefined ? [] : [{ action: "screenshot" as const, name: screenshot, fullPage: true }])];
  const seen: string[] = [];
  let problems = 0;
  let last: BrowserReply | undefined;
  for (const [i, step] of steps.entries()) {
    last = await browse(env, step, target, context);
    problems += problemCount(last);
    const { console: logs, errors, failedRequests } = last.problems;
    seen.push(...errors.map((e) => `page error: ${e}`), ...logs.map((c) => `console ${c}`), ...failedRequests.map((r) => `request ${r}`));
    if (!last.ok) {
      return { exitCode: 1, output: [`step ${i + 1} (${step.action}) failed: ${last.error ?? "unknown"}`, ...seen, last.page?.text ?? ""].join("\n"), problems };
    }
  }
  return {
    exitCode: 0,
    output: [...seen, `url: ${last?.page?.url ?? ""}`, last?.page?.text ?? ""].join("\n"),
    problems,
    ...(last?.screenshot === undefined ? {} : { screenshot: last.screenshot }),
  };
}

/** rig の assets を sandbox に置く。毎回置き直し、builder が写しを書き換えていても固定層の中身に戻す。 */
export async function installPlaybook(env: ExecutionEnv, rig: Pick<RigManifest, "assets">, dir: string, context: Context): Promise<void> {
  for (const [path, content] of Object.entries(rig.assets ?? {})) {
    const target = `${dir}/${path}`;
    const parent = target.slice(0, target.lastIndexOf("/"));
    await sh(env, `mkdir -p ${quote(parent)}`, context, undefined, 30);
    const written = await env.writeFile(target, content, context);
    if (!written.ok) throw new Error(`could not put the playbook file ${path} into the sandbox: ${written.error.message}`);
    // script は流せるようにする。
    if (/\.(sh|mjs|js|ts|py)$/.test(path)) await sh(env, `chmod +x ${quote(target)}`, context, undefined, 30);
  }
}
