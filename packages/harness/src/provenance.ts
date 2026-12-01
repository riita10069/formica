import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { deniedPackages, isLockfile, type FixedLayerRules } from "@formica/core";
import { createHash } from "node:crypto";
import { sh } from "./checks.ts";

/**
 * builder の commit がどこから来たか。どの役割のどの session が、どの Issue のために、どのモデルで、どの固定層の決まりの下で、
 * どのイメージの sandbox で作ったかを、commit の trailer と証拠に残す。PR を読む人と Harness Improvement Loop が、あとから
 * 同じ commit を作った条件を辿れるようにする。
 */
export interface Provenance {
  readonly role: string;
  readonly session: string;
  /** owner/repo#番号。作業の依頼が Issue を名指したときだけ。 */
  readonly issue?: string;
  /** provider/modelId。 */
  readonly model?: string;
  /** 固定層の rules.version と、読んだ規則と信頼ポリシーの sha256。 */
  readonly fixedLayer?: { readonly version: string; readonly sha256: string };
  /** sandbox のイメージの参照。digest があれば digest まで。 */
  readonly image?: string;
}

export interface LockfileHash {
  readonly path: string;
  readonly sha256: string;
}

/** 固定層の規則と信頼ポリシーの hash。どちらも読んだ値から数え、同じ決まりなら同じ hash になる。 */
export function fixedLayerHash(rules: FixedLayerRules, policy?: string): string {
  return createHash("sha256")
    .update(JSON.stringify(rules))
    .update("\0")
    .update(policy ?? "")
    .digest("hex");
}

/**
 * trailer の値は sandbox の shell の引数と commit の本文に入るので、改行と引用符を落とし、短く切る。値が空になった trailer は
 * 付けない。
 */
const trailerValue = (value: string | undefined) => (value ?? "").replace(/[^\w.:/@#+= -]/g, "").trim().slice(0, 200);

/** commit に付ける trailer。git の Key: value の形で、値の無いものは外す。 */
export function provenanceTrailers(p: Provenance): string[] {
  const entries: [string, string | undefined][] = [
    ["Formica-Role", p.role],
    ["Formica-Session", p.session],
    ["Formica-Issue", p.issue],
    ["Formica-Model", p.model],
    ["Formica-Fixed-Layer", p.fixedLayer === undefined ? undefined : `${p.fixedLayer.version} sha256:${p.fixedLayer.sha256}`],
    ["Formica-Image", p.image],
  ];
  return entries.flatMap(([key, value]) => {
    const v = trailerValue(value);
    return v === "" ? [] : [`${key}: ${v}`];
  });
}

/** git commit に渡す --trailer の引数。値は trailerValue で引用符を落としてあるので、一重の引用符で囲めば shell が分けない。 */
export const trailerArgs = (p: Provenance): string => provenanceTrailers(p).map((t) => `--trailer '${t}'`).join(" ");

/** PR の本文と証拠のコメントに載せる来歴の行。 */
export function renderProvenance(p: Provenance | undefined, lockfiles: readonly LockfileHash[] = []): string[] {
  if (p === undefined && lockfiles.length === 0) return [];
  return [
    ...(p === undefined ? [] : provenanceTrailers(p).map((t) => `- ${t.replace(/^([\w-]+): /, "$1: `")}\``)),
    ...lockfiles.slice(0, 20).map((l) => `- Lockfile \`${l.path.replace(/`/g, "")}\`: sha256 \`${l.sha256}\``),
  ];
}

/** 作業ツリーの path として読んでよい名前。shell に渡すので、引用符や空白を含む名前は読まない。 */
const SAFE_PATH = /^[\w.@+/-]+$/;

/**
 * 作業ツリーの lockfile を探し、中身の hash と、固定層の denylist にある package@version を返す。git が追う file と、ignore
 * されていない新しい file を読む。node_modules や vendor の下の lockfile は ignore されるので数えない。
 */
export async function scanLockfiles(env: ExecutionEnv, context: Context, rules?: Pick<FixedLayerRules, "denylist">): Promise<{ lockfiles: LockfileHash[]; denied: string[] }> {
  const listed = await sh(env, "git ls-files -co --exclude-standard", context);
  if (listed.exitCode !== 0) return { lockfiles: [], denied: [] };
  const paths = listed.output
    .split("\n")
    .map((l) => l.trim())
    .filter((p) => p !== "" && isLockfile(p) && SAFE_PATH.test(p) && !p.split("/").includes(".."))
    .sort();
  const deny = rules?.denylist?.packages ?? [];
  const lockfiles: LockfileHash[] = [];
  const denied: string[] = [];
  for (const path of paths) {
    const read = await env.readBinaryFile(path, context).catch(() => undefined);
    if (read?.ok !== true) continue;
    const bytes = Buffer.from(read.value);
    lockfiles.push({ path, sha256: createHash("sha256").update(bytes).digest("hex") });
    for (const pkg of deniedPackages(deny, path, bytes.toString("utf8"))) denied.push(`${path} pins ${pkg}, which the fixed layer's denylist refuses`);
  }
  return { lockfiles, denied };
}
