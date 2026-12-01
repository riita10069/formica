import { rmSync, writeFileSync } from "node:fs";

/**
 * 役割が session を開く前に答えを確かめる proxy。credential は認証の proxy で、GitHub と Slack に名乗る道はここにしかない。
 * mcp と web は、Agent の YAML と instance がつないだときだけ確かめる。
 */
export interface Dependency {
  readonly name: string;
  /** /healthz を答える URL。 */
  readonly url: string;
  /**
   * 答えたとみなす状態。認証の proxy と web の proxy は /healthz に 200 を返す。MCP の proxy は /healthz を持たず、知らない道に
   * 404 を返すので、5xx でない答えを、動いている印にする。
   */
  readonly accept?: (status: number) => boolean;
}

/** proxy の base URL から /healthz の URL を作る。/github や /servers/<名前> の道は外し、origin に付ける。 */
export function healthzOf(base: string): string {
  return new URL("/healthz", base).toString();
}

/** どれも答えれば undefined、答えないものがあればその名前と理由を返す。 */
export async function unanswered(dependencies: readonly Dependency[], call: typeof fetch = fetch, timeoutMs = 3_000): Promise<string | undefined> {
  for (const dependency of dependencies) {
    const accept = dependency.accept ?? ((status: number) => status === 200);
    try {
      const answer = await call(dependency.url, { signal: AbortSignal.timeout(timeoutMs) });
      await answer.body?.cancel().catch(() => undefined);
      if (!accept(answer.status)) return `${dependency.name} answered ${answer.status}`;
    } catch (error) {
      return `${dependency.name} did not answer: ${String(error).slice(0, 200)}`;
    }
  }
  return undefined;
}

/**
 * 依るものがどれも答えるまで待つ。答えないまま session を開くと、GitHub に書けないまま仕事を始め、途中で落ちて試し直しを繰り返す。
 * 待つ間は Pod を NotReady のままにし、運用者に見えるようにする。止める signal が来たら投げる。
 */
export async function waitForDependencies(
  dependencies: readonly Dependency[],
  options: { readonly signal?: AbortSignal; readonly fetch?: typeof fetch; readonly intervalMs?: number; readonly log?: (message: string, fields?: Record<string, unknown>) => void } = {},
): Promise<void> {
  let told = 0;
  for (;;) {
    if (options.signal?.aborted === true) throw new Error("stopped while waiting for the proxies");
    const problem = await unanswered(dependencies, options.fetch);
    if (problem === undefined) return;
    if (told++ % 10 === 0) options.log?.("waiting for the proxies before opening sessions", { problem });
    await new Promise((resolve) => setTimeout(resolve, options.intervalMs ?? 2_000));
  }
}

/**
 * kubelet の readinessProbe が見る印のファイル。probe は exec で test -f を流すので、harness は口を開かない。依るものが
 * 答えればファイルを置き、答えなくなれば消して NotReady に戻す。
 */
export function markReady(file: string, ready: boolean): void {
  try {
    if (ready) writeFileSync(file, `${new Date().toISOString()}\n`);
    else rmSync(file, { force: true });
  } catch {
    // 印を書けなくても仕事は止めない。probe が NotReady のままになり、運用者に見える。
  }
}

/** 動き始めたあとも依るものを確かめ直し、印をそろえる。止める関数を返す。 */
export function watchReadiness(file: string, dependencies: readonly Dependency[], options: { readonly fetch?: typeof fetch; readonly intervalMs?: number; readonly log?: (message: string, fields?: Record<string, unknown>) => void } = {}): () => void {
  let last = true;
  markReady(file, true);
  const timer = setInterval(() => {
    void unanswered(dependencies, options.fetch).then((problem) => {
      const ready = problem === undefined;
      if (ready !== last) options.log?.(ready ? "the proxies answer again" : "a proxy stopped answering", ready ? {} : { problem });
      last = ready;
      markReady(file, ready);
    });
  }, options.intervalMs ?? 15_000);
  timer.unref();
  return () => {
    clearInterval(timer);
    markReady(file, false);
  };
}
