import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";

/** モデルに返す出力は末尾だけを残す。コンパイルエラーの大量の出力で context を埋めないため。 */
export const tail = (text: string, max = 4000): string => (text.length <= max ? text : `...${text.slice(-max)}`);

export interface CommandResult {
  readonly command: string;
  readonly exitCode: number;
  readonly output: string;
}

export async function sh(env: ExecutionEnv, command: string, context: Context, cwd?: string): Promise<CommandResult> {
  let output = "";
  const result = await env.exec(["sh", "-c", command], { ...(cwd === undefined ? {} : { cwd }), onOutput: (t) => (output += t) }, context);
  if (!result.ok) return { command, exitCode: -1, output: result.error.message };
  return { command, exitCode: result.value.exitCode, output };
}

/** rig の確かめを順に流し、落ちたものを返す。 */
export async function runChecks(
  env: ExecutionEnv,
  checks: readonly { readonly name: string; readonly command: string }[],
  context: Context,
): Promise<{ name: string; result: CommandResult }[]> {
  const failures: { name: string; result: CommandResult }[] = [];
  for (const check of checks) {
    const result = await sh(env, check.command, context);
    if (result.exitCode !== 0) failures.push({ name: check.name, result });
  }
  return failures;
}
