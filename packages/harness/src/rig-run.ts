import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { execCommand, touchedRig, type BrowserStep, type Launch, type Probe, type RigManifest } from "@formica/core";
import { browserTarget, installPlaybook, runBrowserProbe } from "./browser-run.ts";
import { runChecks, sh, tail, type CommandResult } from "./checks.ts";

/** probe 一回の上限の秒数。probe は動いている製品を一度観察するだけなので、長く待たない。 */
export const PROBE_TIMEOUT_SECONDS = 30;

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/**
 * rig の env を command の前に付ける。値は shell の引用をして渡す。playbook を渡すと、固定層の playbook の file を置いた場所を
 * FORMICA_PLAYBOOK として渡し、確かめや probe の script が使えるようにする。
 */
export function withEnv(rig: Pick<RigManifest, "env">, command: string, playbook?: string): string {
  const env = [...Object.entries(rig.env ?? {}), ...(playbook === undefined ? [] : [["FORMICA_PLAYBOOK", playbook] as const])];
  if (env.length === 0) return command;
  return `${env.map(([key, value]) => `export ${key}=${quote(value)}`).join("; ")}; ${command}`;
}

/** 固定層の playbook の file を置く sandbox の中の場所。作業ツリーの外に置き、commit に混ぜない。 */
export const playbookDir = (env: Pick<ExecutionEnv, "cwd">): string => `${runDir(env)}/playbook`;

/** probe の一回の結果。browser の probe は、操作のあいだに出た誤りの数と、撮ったスクショも返す。 */
export interface ProbeResult {
  readonly exitCode: number;
  readonly status: number | undefined;
  readonly output: string;
  readonly problems?: number;
  readonly screenshot?: string;
}

/**
 * rig の probe を一回動かす。exec は引数を引用して埋め、http は sandbox の中の curl で、args の [path, method, body] を送る。
 * browser は sandbox の中のブラウザで args の [path] を開き、actions を順に流す。
 */
export async function runProbe(
  env: ExecutionEnv,
  probe: Probe,
  args: readonly string[],
  context: Context,
  rig: Pick<RigManifest, "env"> & Partial<Pick<RigManifest, "probes">> = {},
  browser: { readonly actions?: readonly BrowserStep[]; readonly screenshot?: string; readonly video?: boolean } = {},
): Promise<ProbeResult> {
  if (probe.kind === "exec") {
    const command = execCommand(probe.command, args, quote);
    const result = await sh(env, withEnv(rig, command, playbookDir(env)), context, undefined, probe.timeoutSeconds ?? PROBE_TIMEOUT_SECONDS);
    return { exitCode: result.exitCode, status: undefined, output: result.output };
  }
  if (probe.kind === "browser") {
    const target = { ...browserTarget({ probes: rig.probes ?? [probe] }, probe.baseUrl), ...(browser.video === true ? { video: true } : {}) };
    const seen = await runBrowserProbe(env, target, args[0] ?? "/", browser.actions ?? [], context, browser.screenshot);
    return { exitCode: seen.exitCode, status: undefined, output: seen.output, problems: seen.problems, ...(seen.screenshot === undefined ? {} : { screenshot: seen.screenshot }) };
  }
  const url = `${probe.baseUrl.replace(/\/$/, "")}${args[0] ?? "/"}`;
  const method = (args[1] ?? "GET").toUpperCase();
  if (!/^(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)$/.test(method)) return { exitCode: 2, status: undefined, output: `unknown HTTP method ${method}` };
  const body = args[2] === undefined ? "" : ` -H 'content-type: application/json' --data-binary ${quote(args[2])}`;
  // 応答の置き場は呼び出しごとに mktemp で作り、並んで走る probe と取り合わない。
  // 答えない製品で止まらないよう、curl にも上限を付ける。
  const limit = probe.timeoutSeconds ?? PROBE_TIMEOUT_SECONDS;
  const result = await sh(env, `out=$(mktemp); curl -s --max-time ${limit} -X ${method}${body} -o "$out" -w '%{http_code}' ${quote(url)}; c=$?; echo; cat "$out"; rm -f "$out"; exit $c`, context, undefined, limit + 10);
  const [status, ...rest] = result.output.split("\n");
  return { exitCode: result.exitCode, status: Number(status), output: rest.join("\n") };
}

/**
 * 一つの scenario の step が値を受け渡す置き場。exec の probe には FORMICA_SCENARIO として渡り、前の step の probe が書いたもの
 * (上げた deck の id など) を後の step の probe が読める。slidev-spot の #79 の QA は、publish した deck をその id で消す step を
 * 書けなかった。どの probe も決まった一つのコマンドしか走らせず、step の間で値を持ち越せなかったからだ。
 */
export const scenarioDir = (env: Pick<ExecutionEnv, "cwd">): string => `${runDir(env)}/scenario`;

/** scenario の置き場を空にして作り直し、置き場を FORMICA_SCENARIO として足した rig を返す。前の scenario の値を持ち越さない。 */
export async function freshScenario<R extends Pick<RigManifest, "env">>(env: ExecutionEnv, rig: R, ctx: Context, reset = true): Promise<R> {
  const dir = scenarioDir(env);
  await sh(env, `${reset ? `rm -rf ${quote(dir)} && ` : ""}mkdir -p ${quote(dir)}`, ctx, undefined, 30);
  return { ...rig, env: { ...(rig.env ?? {}), FORMICA_SCENARIO: dir } };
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
async function start(env: ExecutionEnv, rig: RigManifest, launch: Launch, name: string, restart: boolean, ctx: Context): Promise<"running" | "started"> {
  const dir = runDir(env);
  const pid = `${dir}/${name}.pid`;
  const log = `${dir}/${name}.log`;
  const alive = (await sh(env, `[ -f ${pid} ] && kill -0 "$(cat ${pid})" 2>/dev/null`, ctx)).exitCode === 0;
  if (alive && !restart) return "running";
  if (alive) await sh(env, `kill -TERM -- -"$(cat ${pid})" 2>/dev/null || kill -TERM "$(cat ${pid})" 2>/dev/null; for i in $(seq 50); do kill -0 "$(cat ${pid})" 2>/dev/null || break; sleep 0.1; done; kill -KILL -- -"$(cat ${pid})" 2>/dev/null; true`, ctx);
  // 新しい process group で起動し、止めるときに子の process もまとめて止める。background の job は group の先頭ではないので、setsid は
  // fork せずに exec し、$! がそのまま新しい group の番号になる。mkdir は background に回さず、pid を書く前に済ませる。
  const command = withEnv(rig, launch.command, playbookDir(env));
  await sh(env, `mkdir -p ${dir}; if command -v setsid >/dev/null; then setsid sh -c ${quote(command)} > ${log} 2>&1 < /dev/null & else nohup sh -c ${quote(command)} > ${log} 2>&1 < /dev/null & fi; echo $! > ${pid}`, ctx);
  if (launch.ready === undefined) return "started";
  const deadline = Date.now() + (launch.timeoutSeconds ?? 60) * 1000;
  // ready の一回ごとにも、残りの時間を上限にする。答えない製品に ready の curl が待ち続けると、launch の上限が効かない。
  const remaining = () => Math.max(1, (deadline - Date.now()) / 1000);
  while ((await sh(env, withEnv(rig, launch.ready, playbookDir(env)), ctx, undefined, remaining())).exitCode !== 0) {
    if (Date.now() > deadline) throw new Error(`${name} did not become ready: ${tail((await sh(env, `cat ${log}`, ctx)).output, 1000)}`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  // ready に答えたのが、いま起動した process か。前の process が止まらずに port を持ったままだと、新しい process は port を取れずに
  // 終わり、ready には前の process が答える。slidev-spot の judge は、起動し直すたびに DATA_DIR が空になるのに、前に上げた資料が
  // 見え続け、確かめを二つ落とした。
  // port を取れなかった process が終わるまでの間に、前の process が ready に答えることがあるので、少し待ってから見る。
  if ((await sh(env, `sleep 1; kill -0 "$(cat ${pid})" 2>/dev/null`, ctx)).exitCode !== 0) {
    throw new Error(`${name} exited right after it started, and something else answers its ready check, so an earlier process may still hold its port: ${tail((await sh(env, `cat ${log}`, ctx)).output, 1000)}`);
  }
  return "started";
}

/**
 * rig の周りの部品と製品を sandbox の中で起動し、それぞれの ready が通るまで待つ。周りの部品は動いていればそのまま使い、製品は
 * 起動し直して今のコードで動かす。builder、judge、Outer の回帰を確かめる採点する Job が同じやり方で起動する。
 */
export async function launchProduct(env: ExecutionEnv, rig: RigManifest, ctx: Context): Promise<void> {
  await startServices(env, rig, ctx);
  if (rig.launch !== undefined) await start(env, rig, rig.launch, "product", true, ctx);
}

/** 周りの部品と製品を、動いていなければ起動する。restart なら製品は今のコードで起動し直す。ブラウザで歩き回る前に使う。 */
/**
 * 戻り値は、動いていなかった製品をこの呼び出しで起動したか。歩き回る途中で製品が止まり、次の open が黙って起動し直すと、
 * launch が DATA_DIR を空にして、ほかの helper が上げたデータが消えたように見える (slidev-spot#61 の builder)。
 */
export async function startProduct(env: ExecutionEnv, rig: RigManifest, restart: boolean, ctx: Context): Promise<boolean> {
  // 同じ sandbox で subagent が並んでブラウザを開くと、それぞれが製品を起こしにかかり、同じ port を取り合う。sandbox ごとに一つずつ
  // 順に起こし、あとの呼び出しは動いている製品を見つけて何もしない。
  const previous = starting.get(env.id) ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(async () => {
    await startServices(env, rig, ctx);
    return rig.launch === undefined ? false : (await start(env, rig, rig.launch, "product", restart, ctx)) === "started";
  });
  starting.set(env.id, next);
  try {
    return await next;
  } finally {
    if (starting.get(env.id) === next) starting.delete(env.id);
  }
}

const starting = new Map<string, Promise<boolean>>();

/**
 * judge が採点の間、製品を動かしておく。最初は今のコードで起動し直し、そのあとは動いていなければ起動する。sandbox を取り直すと
 * env の id は同じまま製品は止まっているので、起動した印だけで飛ばすと、動いていない製品を観察して正しい build を落とす。
 */
export async function ensureProduct(env: ExecutionEnv, rig: RigManifest, launched: Set<string>, ctx: Context): Promise<void> {
  if (rig.launch === undefined) return;
  if (launched.has(env.id)) return void (await startProduct(env, rig, false, ctx));
  await launchProduct(env, rig, ctx);
  launched.add(env.id);
}

/**
 * 周りの部品だけを起動する。確かめの command が DB のような部品につなぐ結合テストも、本物と同じ形で流れる。その前に、固定層の
 * playbook の file を置き直す。
 */
export async function startServices(env: ExecutionEnv, rig: RigManifest, ctx: Context): Promise<void> {
  await installPlaybook(env, rig, playbookDir(env), ctx);
  for (const [i, service] of (rig.services ?? []).entries()) await start(env, rig, service, `service-${service.name ?? String(i)}`, false, ctx);
}

/**
 * rig の確かめを、rig の env を付けて流す。単体テストは周りの部品を待たずに先に流し、すぐに結果を返す。結合テストは周りの部品を
 * 起動してから流す。単体テストが落ちていれば、結合テストは流さない。
 */
export async function runRigChecks(env: ExecutionEnv, rig: RigManifest, ctx: Context, seen?: { name: string; result: CommandResult }[]) {
  const command = (c: RigManifest["checks"][number]) => ({ ...c, command: withEnv(rig, c.command, playbookDir(env)) });
  const unit = rig.checks.filter((c) => c.level !== "integration");
  const integration = rig.checks.filter((c) => c.level === "integration");
  await installPlaybook(env, rig, playbookDir(env), ctx);
  // 単体テストだけの rig でも、周りの部品は今までどおり先に起動する。単体テストの command が部品を使う rig が、すでにあるため。
  if (integration.length === 0) {
    await startServices(env, rig, ctx);
    return runChecks(env, unit.map(command), ctx, seen);
  }
  const failed = await runChecks(env, unit.map(command), ctx, seen);
  if (failed.length > 0) return failed;
  await startServices(env, rig, ctx);
  return runChecks(env, integration.map(command), ctx, seen);
}

/**
 * rig の動作確認の手順を流し、通らなかった手順の理由を返す。製品を起動してから、手順ごとに probe で観察する。builder は仕上げの前に、
 * judge は最終確認で、同じ手順を流す。
 */
export async function runPlaybook(env: ExecutionEnv, rig: RigManifest, context: Context, video = false): Promise<string[]> {
  return (await runPlaybookWithEvidence(env, rig, context, video)).failures;
}

/** 動作確認の手順を流し、通らなかった手順の理由と、browser の手順が撮ったスクショを返す。スクショは PR と講評の証拠になる。 */
export async function runPlaybookWithEvidence(env: ExecutionEnv, rig: RigManifest, context: Context, video = false): Promise<{ failures: string[]; screenshots: { step: string; path: string }[] }> {
  const steps = rig.playbook ?? [];
  if (steps.length === 0) return { failures: [], screenshots: [] };
  await launchProduct(env, rig, context);
  const failures: string[] = [];
  const screenshots: { step: string; path: string }[] = [];
  for (const step of steps) {
    const probe = rig.probes.find((p) => p.name === step.probe);
    if (probe === undefined) {
      failures.push(`${step.name}: the rig has no probe ${step.probe}`);
      continue;
    }
    const seen = await runProbe(env, probe, step.args ?? [], context, rig, { ...(step.actions === undefined ? {} : { actions: step.actions }), ...(step.screenshot === undefined ? {} : { screenshot: step.screenshot }), ...(video ? { video } : {}) });
    if (seen.screenshot !== undefined) screenshots.push({ step: step.name, path: seen.screenshot });
    const reasons: string[] = [];
    // browser の操作が途中で落ちたら、期待する終了コードを書いていなくても落ちとする。
    const exitExpected = step.expect.exitCode ?? (probe.kind === "browser" ? 0 : undefined);
    if (exitExpected !== undefined && seen.exitCode !== exitExpected) reasons.push(`exit code ${seen.exitCode}, expected ${exitExpected}`);
    if (step.expect.status !== undefined && seen.status !== step.expect.status) reasons.push(`status ${String(seen.status)}, expected ${step.expect.status}`);
    if (step.expect.contains !== undefined && !seen.output.includes(step.expect.contains)) reasons.push(`the output does not contain ${JSON.stringify(step.expect.contains)}`);
    if (step.expect.noConsoleErrors === true && (seen.problems ?? 0) > 0) reasons.push(`the page reported ${seen.problems} error(s) in the console or the network`);
    if (reasons.length > 0) failures.push(`${step.name} (${step.probe}): ${reasons.join("; ")}\n${tail(seen.output, 1500)}`);
  }
  return { failures, screenshots };
}

/** when の command の上限の秒数。当てはまるかを見るだけなので、長く待たない。 */
export const WHEN_TIMEOUT_SECONDS = 30;

/** 今の作業ツリーに当てはまる確かめと手順と charter だけを残した rig と、当てはまらずに外したものの説明。 */
export interface ApplicableRig {
  readonly rig: RigManifest;
  /** 外したもの。`check storybook (when: test -f web/package.json)` の形。 */
  readonly skipped: readonly string[];
}

/**
 * rig の確かめ、動作確認の手順、charter のうち、when が今の作業ツリーに当てはまるものだけを残す。when は sandbox の作業ツリーで、
 * rig の env と FORMICA_PLAYBOOK を付けて三十秒を上限に流し、0 で終われば当てはまる。when の無いものはいつも残す。
 * まだ作っていない機能の確かめを求めると、その機能より前の Issue がどれも終われない。
 */
export async function applicableRig(env: ExecutionEnv, rig: RigManifest, context: Context): Promise<ApplicableRig> {
  const entries = [...rig.checks, ...(rig.playbook ?? []), ...(rig.explore ?? [])];
  if (!entries.some((e) => e.when !== undefined)) return { rig, skipped: [] };
  const answers = new Map<string, boolean>();
  const applies = async (when: string | undefined): Promise<boolean> => {
    if (when === undefined) return true;
    const known = answers.get(when);
    if (known !== undefined) return known;
    const result = await sh(env, withEnv(rig, when, playbookDir(env)), context, undefined, WHEN_TIMEOUT_SECONDS);
    answers.set(when, result.exitCode === 0);
    return result.exitCode === 0;
  };
  const skipped: string[] = [];
  const keep = async <T extends { readonly name: string; readonly when?: string }>(kind: string, list: readonly T[]): Promise<T[]> => {
    const kept: T[] = [];
    for (const entry of list) {
      if (await applies(entry.when)) kept.push(entry);
      else skipped.push(`${kind} ${entry.name} (when: ${entry.when ?? ""})`);
    }
    return kept;
  };
  const checks = await keep("check", rig.checks);
  const playbook = rig.playbook === undefined ? undefined : await keep("playbook step", rig.playbook);
  const explore = rig.explore === undefined ? undefined : await keep("charter", rig.explore);
  return { rig: { ...rig, checks, ...(playbook === undefined ? {} : { playbook }), ...(explore === undefined ? {} : { explore }) }, skipped };
}

/**
 * 確かめと動作確認の手順を流し、周りの部品や製品が起動しなかったことも、通らなかった確かめとして返す。起動の失敗で投げると、
 * 理由がモデルにも講評にも届かない。builder の verify と hook、judge の最終確認が同じものを使う。when が当てはまらない確かめと
 * 手順は流さず、外したものと、当てはまるものだけを残した rig を一緒に返す。
 */
export async function verifyRig(
  env: ExecutionEnv,
  rig: RigManifest,
  context: Context,
  options: {
    readonly video?: boolean;
    /** 変えたファイル。渡せば、touches のある playbook の手順と charter は、当たるものだけを流して求める。 */
    readonly changed?: readonly string[];
    /** false なら playbook の手順を流さない。judge は回帰を自動テストに任せ、変更の確かめは scenario と charter で行う。 */
    readonly playbook?: boolean;
  } = {},
) {
  const whenApplied = await applicableRig(env, rig, context);
  const touched = options.changed === undefined ? { rig: whenApplied.rig, skipped: [] } : touchedRig(whenApplied.rig, options.changed);
  const withoutPlaybook = options.playbook === false ? { ...touched.rig, playbook: [] } : touched.rig;
  const applicable = { rig: withoutPlaybook, skipped: [...whenApplied.skipped, ...touched.skipped] };
  // 通った確かめの出力も残す。builder は commit の証拠として、確かめが何を流して何を出したかを PR に載せる。
  const outputs: { name: string; result: CommandResult }[] = [];
  const checks = await runRigChecks(env, applicable.rig, context, outputs).catch((error: unknown) => [
    { name: "services", result: { command: "start the rig's services", exitCode: 1, output: (error as Error).message } },
  ]);
  const seen = await runPlaybookWithEvidence(env, applicable.rig, context, options.video === true).catch((error: unknown) => ({ failures: [`(launch): the product did not start: ${(error as Error).message}`], screenshots: [] as { step: string; path: string }[] }));
  return { checks, playbook: seen.failures, screenshots: seen.screenshots, outputs, skipped: applicable.skipped, rig: applicable.rig };
}
