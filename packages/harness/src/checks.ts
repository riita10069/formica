import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

/** モデルに返す出力は末尾だけを残す。コンパイルエラーの大量の出力で context を埋めないため。 */
export const tail = (text: string, max = 4000): string => (text.length <= max ? text : `...${text.slice(-max)}`);

export interface CommandResult {
  readonly command: string;
  readonly exitCode: number;
  readonly output: string;
}

/** rig のコマンドに timeout を渡さなかったときの上限の秒数。答えない製品に curl が待ち続けると、確かめも判定も返らない。 */
export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 600;

/** timeout が切ったときの終了コード。GNU と busybox の timeout はどちらも 124 を返す。 */
export const TIMED_OUT = 124;

const quoteShell = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * sandbox の中で sh -c を流す。sandbox の timeout で包み、上限を過ぎたら TERM を、その五秒後に KILL を送る。timeout の無い
 * イメージではそのまま流す。
 */
export async function sh(env: ExecutionEnv, command: string, context: Context, cwd?: string, timeoutSeconds: number = DEFAULT_COMMAND_TIMEOUT_SECONDS): Promise<CommandResult> {
  let output = "";
  const seconds = Math.max(1, Math.ceil(timeoutSeconds));
  const bounded = `if command -v timeout >/dev/null 2>&1; then exec timeout -k 5 ${seconds} sh -c ${quoteShell(command)}; else exec sh -c ${quoteShell(command)}; fi`;
  // 命令を流せなかったときは、誤りの Result で返るときも投げるときも、終了コード -1 にそろえる。
  const result = await env.exec(["sh", "-c", bounded], { ...(cwd === undefined ? {} : { cwd }), onOutput: (t) => (output += t) }, context).catch((error: unknown) => ({ ok: false as const, error: error instanceof Error ? error : new Error(String(error)) }));
  if (!result.ok) return { command, exitCode: -1, output: result.error.message };
  const exitCode = result.value.exitCode;
  return { command, exitCode, output: exitCode === TIMED_OUT ? `${output}\n[stopped after ${seconds} seconds]` : output };
}

/** rig の確かめを順に流し、落ちたものを返す。 */
export async function runChecks(
  env: ExecutionEnv,
  checks: readonly { readonly name: string; readonly command: string; readonly timeoutSeconds?: number }[],
  context: Context,
): Promise<{ name: string; result: CommandResult }[]> {
  const failures: { name: string; result: CommandResult }[] = [];
  for (const check of checks) {
    const result = await sh(env, check.command, context, undefined, check.timeoutSeconds);
    if (result.exitCode !== 0) failures.push({ name: check.name, result });
  }
  return failures;
}
