import { randomUUID } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Probe, RigManifest } from "@formica/core";
import { sh, tail } from "./checks.ts";

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** rig の probe を一回動かす。exec は引数を引用して埋め、http は sandbox の中の curl で取りに行く。 */
export async function runProbe(env: ExecutionEnv, probe: Probe, args: readonly string[], context: Context) {
  if (probe.kind === "exec") {
    const command = probe.command.replace(/\{(\d+)\}/g, (_m, i: string) => quote(args[Number(i)] ?? ""));
    const result = await sh(env, command, context);
    return { exitCode: result.exitCode, status: undefined, output: result.output };
  }
  const url = `${probe.baseUrl.replace(/\/$/, "")}${args[0] ?? "/"}`;
  // 応答の置き場は呼び出しごとに mktemp で作り、並んで走る probe と取り合わない。
  const result = await sh(env, `out=$(mktemp); curl -s -o "$out" -w '%{http_code}' ${quote(url)}; echo; cat "$out"; rm -f "$out"`, context);
  const [status, ...body] = result.output.split("\n");
  return { exitCode: result.exitCode, status: Number(status), output: body.join("\n") };
}

/**
 * rig の launch で製品を起動し、ready の検査が通るまで待つ。judge と、Outer の回帰を確かめる採点する Job が同じやり方で起動する。
 */
export async function launchProduct(env: ExecutionEnv, rig: RigManifest, ctx: Context): Promise<void> {
  if (rig.launch === undefined) return;
  const log = `/tmp/formica-launch-${randomUUID()}.log`;
  await sh(env, `nohup sh -c ${quote(rig.launch.command)} > ${log} 2>&1 &`, ctx);
  if (rig.launch.ready === undefined) return;
  const deadline = Date.now() + (rig.launch.timeoutSeconds ?? 60) * 1000;
  while ((await sh(env, rig.launch.ready, ctx)).exitCode !== 0) {
    if (Date.now() > deadline) throw new Error(`The product did not become ready: ${tail((await sh(env, `cat ${log}`, ctx)).output, 1000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * rig の動作確認の手順を流し、通らなかった手順の理由を返す。製品を起動してから、手順ごとに probe で観察する。builder は仕上げの前に、
 * judge は最終確認で、同じ手順を流す。
 */
export async function runPlaybook(env: ExecutionEnv, rig: RigManifest, context: Context): Promise<string[]> {
  const steps = rig.playbook ?? [];
  if (steps.length === 0) return [];
  await launchProduct(env, rig, context);
  const failures: string[] = [];
  for (const step of steps) {
    const probe = rig.probes.find((p) => p.name === step.probe);
    if (probe === undefined) {
      failures.push(`${step.name}: the rig has no probe ${step.probe}`);
      continue;
    }
    const seen = await runProbe(env, probe, step.args ?? [], context);
    const reasons: string[] = [];
    if (step.expect.exitCode !== undefined && seen.exitCode !== step.expect.exitCode) reasons.push(`exit code ${seen.exitCode}, expected ${step.expect.exitCode}`);
    if (step.expect.status !== undefined && seen.status !== step.expect.status) reasons.push(`status ${String(seen.status)}, expected ${step.expect.status}`);
    if (step.expect.contains !== undefined && !seen.output.includes(step.expect.contains)) reasons.push(`the output does not contain ${JSON.stringify(step.expect.contains)}`);
    if (reasons.length > 0) failures.push(`${step.name} (${step.probe}): ${reasons.join("; ")}\n${tail(seen.output, 1500)}`);
  }
  return failures;
}
