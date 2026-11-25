import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Launch, Probe, RigManifest } from "@formica/core";
import { runChecks, sh, tail } from "./checks.ts";

/** probe 一回の上限の秒数。probe は動いている製品を一度観察するだけなので、長く待たない。 */
export const PROBE_TIMEOUT_SECONDS = 30;

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** rig の env を command の前に付ける。値は shell の引用をして渡す。 */
export function withEnv(rig: Pick<RigManifest, "env">, command: string): string {
  const env = Object.entries(rig.env ?? {});
  if (env.length === 0) return command;
  return `${env.map(([key, value]) => `export ${key}=${quote(value)}`).join("; ")}; ${command}`;
}

/** rig の probe を一回動かす。exec は引数を引用して埋め、http は sandbox の中の curl で、args の [path, method, body] を送る。 */
export async function runProbe(env: ExecutionEnv, probe: Probe, args: readonly string[], context: Context, rig: Pick<RigManifest, "env"> = {}) {
  if (probe.kind === "exec") {
    const command = probe.command.replace(/\{(\d+)\}/g, (_m, i: string) => quote(args[Number(i)] ?? ""));
    const result = await sh(env, withEnv(rig, command), context, undefined, PROBE_TIMEOUT_SECONDS);
    return { exitCode: result.exitCode, status: undefined, output: result.output };
  }
  const url = `${probe.baseUrl.replace(/\/$/, "")}${args[0] ?? "/"}`;
  const method = (args[1] ?? "GET").toUpperCase();
  if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) return { exitCode: 2, status: undefined, output: `unknown HTTP method ${method}` };
  const body = args[2] === undefined ? "" : ` -H 'content-type: application/json' --data-binary ${quote(args[2])}`;
  // 応答の置き場は呼び出しごとに mktemp で作り、並んで走る probe と取り合わない。
  // 答えない製品で止まらないよう、curl にも上限を付ける。
  const result = await sh(env, `out=$(mktemp); curl -s --max-time ${PROBE_TIMEOUT_SECONDS} -X ${method}${body} -o "$out" -w '%{http_code}' ${quote(url)}; echo; cat "$out"; rm -f "$out"`, context, undefined, PROBE_TIMEOUT_SECONDS + 10);
  const [status, ...rest] = result.output.split("\n");
  return { exitCode: result.exitCode, status: Number(status), output: rest.join("\n") };
}

/**
 * sandbox の中で動かし続ける process の pid と log の置き場。名前ごとに一つで、同じ名前の前の process を見つけて止められる。作業ツリーの
 * 外に置いて commit に混ぜず、作業ツリーごとに分けて、同じ /tmp を使うほかの作業ツリーの process と取り違えない。
 */
export const runDir = (env: Pick<ExecutionEnv, "cwd">): string => `/tmp/formica-run/${createHash("sha256").update(env.cwd).digest("hex").slice(0, 16)}`;

/**
 * 一つの process を起動して ready まで待つ。restart なら同じ名前の前の process を process group ごと止めてから起動し、
 * restart でなければ動いているものはそのまま使う。builder がコードを直すたびに製品は起動し直し、DB のような周りの部品は使い続ける。
 */
async function start(env: ExecutionEnv, rig: RigManifest, launch: Launch, name: string, restart: boolean, ctx: Context): Promise<void> {
  const dir = runDir(env);
  const pid = `${dir}/${name}.pid`;
  const log = `${dir}/${name}.log`;
  const alive = (await sh(env, `[ -f ${pid} ] && kill -0 "$(cat ${pid})" 2>/dev/null`, ctx)).exitCode === 0;
  if (alive && !restart) return;
  if (alive) await sh(env, `kill -TERM -- -"$(cat ${pid})" 2>/dev/null || kill -TERM "$(cat ${pid})" 2>/dev/null; for i in $(seq 50); do kill -0 "$(cat ${pid})" 2>/dev/null || break; sleep 0.1; done; kill -KILL -- -"$(cat ${pid})" 2>/dev/null; true`, ctx);
  // 新しい process group で起動し、止めるときに子の process もまとめて止める。background の job は group の先頭ではないので、setsid は
  // fork せずに exec し、$! がそのまま新しい group の番号になる。mkdir は background に回さず、pid を書く前に済ませる。
  const command = withEnv(rig, launch.command);
  await sh(env, `mkdir -p ${dir}; if command -v setsid >/dev/null; then setsid sh -c ${quote(command)} > ${log} 2>&1 < /dev/null & else nohup sh -c ${quote(command)} > ${log} 2>&1 < /dev/null & fi; echo $! > ${pid}`, ctx);
  if (launch.ready === undefined) return;
  const deadline = Date.now() + (launch.timeoutSeconds ?? 60) * 1000;
  // ready の一回ごとにも、残りの時間を上限にする。答えない製品に ready の curl が待ち続けると、launch の上限が効かない。
  const remaining = () => Math.max(1, (deadline - Date.now()) / 1000);
  while ((await sh(env, withEnv(rig, launch.ready), ctx, undefined, remaining())).exitCode !== 0) {
    if (Date.now() > deadline) throw new Error(`${name} did not become ready: ${tail((await sh(env, `cat ${log}`, ctx)).output, 1000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

/**
 * rig の周りの部品と製品を sandbox の中で起動し、それぞれの ready が通るまで待つ。周りの部品は動いていればそのまま使い、製品は
 * 起動し直して今のコードで動かす。builder、judge、Outer の回帰を確かめる採点する Job が同じやり方で起動する。
 */
export async function launchProduct(env: ExecutionEnv, rig: RigManifest, ctx: Context): Promise<void> {
  await startServices(env, rig, ctx);
  if (rig.launch !== undefined) await start(env, rig, rig.launch, "product", true, ctx);
}

/** 周りの部品だけを起動する。確かめの command が DB のような部品につなぐ結合テストも、本物と同じ形で流れる。 */
export async function startServices(env: ExecutionEnv, rig: RigManifest, ctx: Context): Promise<void> {
  for (const [i, service] of (rig.services ?? []).entries()) await start(env, rig, service, `service-${service.name ?? String(i)}`, false, ctx);
}

/** rig の確かめを、周りの部品を起動したうえで、rig の env を付けて流す。 */
export async function runRigChecks(env: ExecutionEnv, rig: RigManifest, ctx: Context) {
  await startServices(env, rig, ctx);
  return runChecks(env, rig.checks.map((c) => ({ ...c, command: withEnv(rig, c.command) })), ctx);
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
    const seen = await runProbe(env, probe, step.args ?? [], context, rig);
    const reasons: string[] = [];
    if (step.expect.exitCode !== undefined && seen.exitCode !== step.expect.exitCode) reasons.push(`exit code ${seen.exitCode}, expected ${step.expect.exitCode}`);
    if (step.expect.status !== undefined && seen.status !== step.expect.status) reasons.push(`status ${String(seen.status)}, expected ${step.expect.status}`);
    if (step.expect.contains !== undefined && !seen.output.includes(step.expect.contains)) reasons.push(`the output does not contain ${JSON.stringify(step.expect.contains)}`);
    if (reasons.length > 0) failures.push(`${step.name} (${step.probe}): ${reasons.join("; ")}\n${tail(seen.output, 1500)}`);
  }
  return failures;
}

/**
 * 確かめと動作確認の手順を流し、周りの部品や製品が起動しなかったことも、通らなかった確かめとして返す。起動の失敗で投げると、
 * 理由がモデルにも講評にも届かない。builder の verify と hook、judge の最終確認が同じものを使う。
 */
export async function verifyRig(env: ExecutionEnv, rig: RigManifest, context: Context) {
  const checks = await runRigChecks(env, rig, context).catch((error: unknown) => [
    { name: "services", result: { command: "start the rig's services", exitCode: 1, output: (error as Error).message } },
  ]);
  const playbook = await runPlaybook(env, rig, context).catch((error: unknown) => [`(launch): the product did not start: ${(error as Error).message}`]);
  return { checks, playbook };
}
