import { createHash } from "node:crypto";
import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { ObjectStore, RigManifest } from "@formica/core";
import { browserDir } from "@formica/sandbox";
import { browse } from "./browser-run.ts";
import type { LockfileHash, Provenance } from "./provenance.ts";
import { sh } from "./checks.ts";
import { runDir } from "./rig-run.ts";

/**
 * builder が PR に残す、動かした証拠の上限。GitHub の一つの file は 100 MB まで置けるが、PR を開く人がすぐ読める大きさに抑え、
 * 証拠の branch が push のたびに膨らみすぎないようにする。
 */
export const EVIDENCE_LIMITS = { maxBytes: 5 * 1024 * 1024, images: 20, videos: 2, logLines: 400 } as const;

export type EvidenceKind = "image" | "video" | "log";

/** 証拠の一つ。key はオブジェクトストアの置き場で、name は証拠の branch に置く file の名前。 */
export interface EvidenceFile {
  readonly name: string;
  readonly kind: EvidenceKind;
  readonly key: string;
  readonly label: string;
  readonly bytes: number;
}

/** 一つの run が通した commit の証拠。dropped は上限で外したものの説明。 */
export interface EvidenceManifest {
  readonly sha: string;
  readonly files: readonly EvidenceFile[];
  readonly dropped: readonly string[];
  /** この commit を作った役割、session、Issue、モデル、固定層、sandbox のイメージ。commit の trailer と同じ値。 */
  readonly provenance?: Provenance;
  /** 通した作業ツリーの lockfile の中身の hash。同じ依存で作り直せたかを、あとから比べられるようにする。 */
  readonly lockfiles?: readonly LockfileHash[];
}

/** 秘密らしい env の名前。rig の env は秘密を置かない決まりだが、使い捨ての DB のパスワードのような値は入る。 */
const SECRET_NAME = /PASSWORD|SECRET|TOKEN|KEY/i;

/**
 * log に出た、rig の env の秘密らしい値を伏せる。短すぎる値は、伏せると log のほかの文字まで消すので伏せない。rig の env に秘密を
 * 置かない決まりが先にあり、これは製品が起動の log に接続の文字列を出したときの備え。
 */
export function redact(text: string, env: Readonly<Record<string, string>> | undefined): string {
  let out = text;
  const values = Object.entries(env ?? {})
    .filter(([name, value]) => SECRET_NAME.test(name) && value.length >= 4)
    .map(([, value]) => value)
    // 長い値から伏せる。短い値が長い値の一部なら、先に伏せると長い値の残りが出る。
    .sort((a, b) => b.length - a.length);
  for (const value of values) out = out.split(value).join("[redacted]");
  return out;
}

/** 終わりの n 行。 */
export function lastLines(text: string, n: number): string {
  const lines = text.split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines.length <= n ? lines.join("\n") : [`... (${lines.length - n} earlier lines omitted)`, ...lines.slice(-n)].join("\n");
}

/** 証拠の branch に置ける file の名前。 */
export const fileName = (value: string): string => value.replace(/[^A-Za-z0-9._-]+/g, "-").replace(/^[-.]+/, "").slice(0, 80) || "file";

/**
 * 動画を録っているブラウザを閉じ、録った動画を書き出させる。Playwright は context を閉じたときに動画を書くので、閉じずに読むと
 * 空か書きかけの file になる。subagent の子の会話が自分の scope で開いたブラウザも閉じる。
 */
export async function closeRecordingBrowsers(env: ExecutionEnv, context: Context): Promise<void> {
  const base = browserDir(env.cwd);
  const listed = await sh(env, `for d in ${base} ${base}-*; do [ -d "$d/videos" ] && echo "$d"; done; true`, context);
  for (const dir of listed.output.split("\n").map((l) => l.trim()).filter((l) => l.startsWith(base))) {
    const scope = dir === base ? undefined : dir.slice(base.length + 1);
    await browse(env, { action: "close" }, { base: "http://127.0.0.1", hosts: [], ...(scope === undefined ? {} : { scope }), video: true }, context);
  }
}

/**
 * それまでの動画を書き出させて消す。ブラウザの context は run の間ずっと使い続けるので、動画は builder が歩き回った全部を一つに
 * 録り、すぐに上限を越える。最後の確かめの前に消し、PR には通した commit の playbook を流したところだけを残す。
 */
export async function resetRecordings(env: ExecutionEnv, context: Context): Promise<void> {
  await closeRecordingBrowsers(env, context);
  const base = browserDir(env.cwd);
  await sh(env, `rm -rf ${base}/videos ${base}-*/videos`, context);
}

export interface EvidenceInput {
  /** オブジェクトストアの置き場の頭。commit ごとに分ける。 */
  readonly prefix: string;
  readonly sha: string;
  readonly rig: Pick<RigManifest, "env">;
  /** charter と playbook の手順が撮ったスクショ。path は sandbox の中の場所。 */
  readonly screenshots: readonly { readonly label: string; readonly path: string }[];
  /** 確かめの出力。通ったものも含む。 */
  readonly checks: readonly { readonly name: string; readonly output: string }[];
  readonly provenance?: Provenance;
  readonly lockfiles?: readonly LockfileHash[];
}

/**
 * builder の sandbox から、通した commit の証拠を集めてオブジェクトストアに置く。スクショ、ブラウザの動画、製品と周りの部品の
 * log の終わり、確かめの出力の終わり。log と出力は rig の env の秘密らしい値を伏せる。上限を越えたものは外し、外したことを残す。
 * 集めた動画は消し、次の一件の run が前の件の動画を自分の証拠として出さないようにする。
 *
 * judge の sandbox からは集めない。judge の観察とスクショは holdout の scenario の値を写しうるので、builder の書ける置き場にも
 * GitHub にも出さない。
 */
export async function collectEvidence(env: ExecutionEnv, objects: ObjectStore, input: EvidenceInput, context: Context): Promise<{ key: string; manifest: EvidenceManifest }> {
  const files: EvidenceFile[] = [];
  const dropped: string[] = [];
  const names = new Set<string>();
  const unique = (name: string) => {
    let candidate = name;
    for (let i = 2; names.has(candidate); i++) candidate = name.replace(/(\.[a-z0-9]+)?$/, `-${i}$1`);
    names.add(candidate);
    return candidate;
  };
  const putBinary = async (kind: EvidenceKind, path: string, label: string, name: string) => {
    const read = await env.readBinaryFile(path, context).catch(() => undefined);
    // sandbox の /tmp は眠ると消えるので、記録したときに残した写しから読む。
    const bytes = read?.ok === true ? read.value : kind === "image" ? await objects.get(shotKey(env.cwd, path)).catch(() => undefined) : undefined;
    if (bytes === undefined) return dropped.push(`${label}: could not read ${path}`);
    if (bytes.byteLength > EVIDENCE_LIMITS.maxBytes) return dropped.push(`${label}: ${bytes.byteLength} bytes is over the ${EVIDENCE_LIMITS.maxBytes} byte limit`);
    const file = unique(name);
    const key = `${input.prefix}/${file}`;
    await objects.put(key, bytes);
    files.push({ name: file, kind, key, label, bytes: bytes.byteLength });
  };
  const putText = async (label: string, name: string, text: string) => {
    const body = lastLines(redact(text, input.rig.env), EVIDENCE_LIMITS.logLines);
    const file = unique(name);
    const key = `${input.prefix}/${file}`;
    await objects.put(key, body);
    files.push({ name: file, kind: "log", key, label, bytes: Buffer.byteLength(body) });
  };

  const seen = new Set<string>();
  for (const shot of input.screenshots) {
    if (seen.has(shot.path)) continue;
    seen.add(shot.path);
    if (files.filter((f) => f.kind === "image").length >= EVIDENCE_LIMITS.images) {
      dropped.push(`${shot.label}: over the ${EVIDENCE_LIMITS.images} screenshot limit`);
      continue;
    }
    await putBinary("image", shot.path, shot.label, `${fileName(shot.label)}.png`);
  }

  // 新しい動画から残す。scope ごとのブラウザが、それぞれの context で一つずつ録る。
  const base = browserDir(env.cwd);
  const videos = await sh(env, `for f in ${base}/videos/*.webm ${base}-*/videos/*.webm; do [ -f "$f" ] && echo "$(stat -c %Y "$f") $f"; done; true`, context);
  const listed = videos.output
    .split("\n")
    .map((l) => /^(\d+) (\/\S+\.webm)$/.exec(l.trim()))
    .filter((m) => m !== null)
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .map((m) => m[2]!);
  for (const [i, path] of listed.entries()) {
    if (files.filter((f) => f.kind === "video").length >= EVIDENCE_LIMITS.videos) {
      dropped.push(`video ${i + 1}: over the ${EVIDENCE_LIMITS.videos} video limit`);
      continue;
    }
    await putBinary("video", path, `browser session ${i + 1}`, `session-${i + 1}.webm`);
  }
  if (listed.length > 0) await sh(env, `rm -rf ${base}/videos ${base}-*/videos`, context);

  const dir = runDir(env);
  const logs = await sh(env, `for f in ${dir}/*.log; do [ -f "$f" ] && basename "$f" .log; done; true`, context);
  for (const name of logs.output.split("\n").map((l) => l.trim()).filter((l) => /^[A-Za-z0-9._-]+$/.test(l))) {
    const read = await sh(env, `tail -n ${EVIDENCE_LIMITS.logLines} ${dir}/${name}.log`, context);
    await putText(`${name} log`, `${fileName(name)}.log`, read.output);
  }
  for (const check of input.checks) await putText(`check ${check.name}`, `check-${fileName(check.name)}.log`, check.output);

  const manifest: EvidenceManifest = {
    sha: input.sha,
    files,
    dropped,
    ...(input.provenance === undefined ? {} : { provenance: input.provenance }),
    ...(input.lockfiles === undefined ? {} : { lockfiles: input.lockfiles }),
  };
  const key = `${input.prefix}/manifest.json`;
  await objects.put(key, JSON.stringify(manifest));
  return { key, manifest };
}

/**
 * 一件ごとの証拠を、PR に残す一つの束にまとめる。上限は束の全体で数え、あとの一件のものを先に残す。log は同じ名前ならあとの一件の
 * ものだけを残す。製品の log は一件ごとに起動し直した最後のものなので、最後の一件のものが今のコードの log になる。
 */
export function mergeEvidence(manifests: readonly EvidenceManifest[]): { files: EvidenceFile[]; dropped: string[]; provenance?: Provenance; lockfiles?: readonly LockfileHash[] } {
  const files: EvidenceFile[] = [];
  const dropped: string[] = [];
  const names = new Set<string>();
  const counts = { image: 0, video: 0, log: 0 };
  const limit = { image: EVIDENCE_LIMITS.images, video: EVIDENCE_LIMITS.videos, log: Number.POSITIVE_INFINITY };
  for (const [i, manifest] of [...manifests].reverse().entries()) {
    dropped.push(...manifest.dropped);
    for (const file of manifest.files) {
      const name = file.kind === "log" ? file.name : `${manifests.length - i}-${file.name}`;
      if (names.has(name)) continue;
      if (counts[file.kind] >= limit[file.kind]) {
        dropped.push(`${file.label}: over the ${file.kind} limit`);
        continue;
      }
      names.add(name);
      counts[file.kind]++;
      files.push({ ...file, name });
    }
  }
  // 来歴は、push する head を作った最後の一件のものを使う。
  const last = [...manifests].reverse().find((m) => m.provenance !== undefined || m.lockfiles !== undefined);
  return { files, dropped, ...(last?.provenance === undefined ? {} : { provenance: last.provenance }), ...(last?.lockfiles === undefined ? {} : { lockfiles: last.lockfiles }) };
}

/** 止めた run の作業領域を包むときの上限。大きすぎる作業領域は包まず、git の状態と差分の頭だけを残す。 */
export const STOPPED_ARCHIVE_LIMITS = { maxBytes: 32 * 1024 * 1024, diffBytes: 1024 * 1024, seconds: 120 } as const;

/**
 * 止めた run の sandbox を消す前に、作業領域と rig の process の log を tar.gz にして置き場に残す。sandbox を消すと作業領域の EBS も
 * 消え、止まる直前に何が起きていたかを後から確かめられなくなる。node_modules と .git の objects と .gitignore に書かれたものは
 * 包まない。commit は作業ツリーの bundle に残り、依存は入れ直せる。上限を越えたら tar は置かず、git の状態と差分の頭を置く。
 * put は置き場に書く関数で、builder は自分の bundle の置き場に、judge は holdout の置き場に新しいキーとして書く。
 */
export async function archiveStoppedWorkspace(
  env: ExecutionEnv,
  put: (key: string, body: Uint8Array | string) => Promise<unknown>,
  prefix: string,
  context: Context,
  now: Date = new Date(),
): Promise<string> {
  const stamp = now.toISOString().replace(/[:.]/g, "-");
  const path = `/tmp/formica-stopped-${stamp}.tar.gz`;
  const logs = runDir(env);
  // 包む file の一覧。git のリポジトリなら、追跡している file と .gitignore に書かれていない新しい file、.git の objects の外を包む。
  // tar の --exclude-vcs-ignores は dist/ のような書き方を読まないので、git に選ばせる。rig の process の log は絶対の path で足し、
  // tar が頭の / を外して tmp/formica-run/ の下に置く。
  const list = [
    `if git rev-parse --git-dir >/dev/null 2>&1; then git ls-files -z -co --exclude-standard; find .git -path .git/objects -prune -o -type f -print0; else find . -path ./node_modules -prune -o -type f -print0; fi | grep -zEv '(^|/)node_modules/'`,
    `[ -d ${logs} ] && find ${logs} -type f -print0`,
  ];
  const packed = await sh(
    env,
    [
      `rm -f ${path}`,
      // 失敗の理由は tar の終わりの行に出る。
      `{ ${list.join("; ")}; } | tar -czf ${path} --null --no-recursion -T - 2>&1 | grep -v 'Removing leading' | tail -n 5`,
      `stat -c %s ${path}`,
    ].join("; "),
    context,
    env.cwd,
    STOPPED_ARCHIVE_LIMITS.seconds,
  );
  const bytes = Number(packed.output.trim().split("\n").at(-1));
  try {
    if (Number.isFinite(bytes) && bytes > 0 && bytes <= STOPPED_ARCHIVE_LIMITS.maxBytes) {
      const read = await env.readBinaryFile(path, context);
      if (read.ok) {
        const key = `${prefix}/stopped-${stamp}.tar.gz`;
        await put(key, read.value);
        return key;
      }
    }
    const status = await sh(env, `git status --short | head -n 400; echo; git diff HEAD | head -c ${STOPPED_ARCHIVE_LIMITS.diffBytes}`, context, env.cwd, 60);
    const reason = Number.isFinite(bytes) ? `${bytes} bytes, over the ${STOPPED_ARCHIVE_LIMITS.maxBytes} byte limit` : lastLines(packed.output, 5);
    const key = `${prefix}/stopped-${stamp}.txt`;
    await put(key, `The workspace archive was not kept (${reason}).\n\n${status.output}`);
    return key;
  } finally {
    await sh(env, `rm -f ${path}`, context).catch(() => undefined);
  }
}

/**
 * charter のスクショの写しの置き場。スクショは sandbox の /tmp に撮るが、/tmp は sandbox が眠ると消える。長い件の終わりに証拠を
 * 集めるころには、先に歩いた charter のスクショが無かった (#51、#38)。記録したときに写しを置き、証拠を集めるときに読む。
 * 置き場は builder の IAM が書ける bundles/builder-* の下。
 */
export function shotKey(cwd: string, path: string): string {
  return `bundles/builder-shots/${createHash("sha256").update(`${cwd}\n${path}`).digest("hex").slice(0, 32)}.png`;
}

/** 記録した charter のスクショの写しを置く。読めないものは飛ばす。 */
export async function keepScreenshots(env: ExecutionEnv, objects: ObjectStore, paths: readonly string[], context: Context): Promise<void> {
  for (const path of paths) {
    const read = await env.readBinaryFile(path, context).catch(() => undefined);
    if (read?.ok === true && read.value.byteLength <= EVIDENCE_LIMITS.maxBytes) await objects.put(shotKey(env.cwd, path), read.value).catch(() => undefined);
  }
}
