import type { Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { parseRigManifest, type RigManifest } from "@formica/core";
import { sh, tail } from "./checks.ts";
import { verifyRig } from "./rig-run.ts";

/**
 * 人が固定層の rig や playbook を変える PR を出したとき、judge がその PR の head の rig を新しい sandbox で流して、結果を PR に
 * 残す。固定層は builder が書けないので、変えた手順が本当に通るかを確かめるのは、これまで人か運用者の手作業だった
 * (riita10069/slidev-spot#60)。印には流した commit を書き、同じ head では流し直さない。
 */
export const FIXED_TRIED_MARK = "<!-- formica:fixed-layer-tried";

export const triedMark = (sha: string): string => `${FIXED_TRIED_MARK} ${sha} -->`;

/** 製品の rig と playbook の file が、リポジトリの .formica の下のどこにあるか。 */
export function fixedLayerPaths(repo: string): { readonly rig: string; readonly playbook: string } {
  const key = repo.replace("/", "__");
  return { rig: `.formica/rigs/${key}.json`, playbook: `.formica/playbooks/${key}/` };
}

/** PR が、その製品の rig か playbook を変えるか。 */
export function changesRig(repo: string, files: readonly string[]): boolean {
  const paths = fixedLayerPaths(repo);
  return files.some((f) => f === paths.rig || f.startsWith(paths.playbook));
}

const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;

/** sandbox の作業ツリーの .formica から rig を読み、playbook の file を assets に持たせる。固定層の loadRig と同じ形にする。 */
export async function rigFromWorktree(env: ExecutionEnv, repo: string, context: Context): Promise<RigManifest> {
  const paths = fixedLayerPaths(repo);
  const read = async (path: string) => {
    const result = await sh(env, `cat ${quote(path)}`, context, undefined, 30);
    if (result.exitCode !== 0) throw new Error(`${path} is missing from the pull request's head`);
    return result.output;
  };
  const rig = parseRigManifest(JSON.parse(await read(paths.rig)));
  const assets: Record<string, string> = {};
  for (const file of rig.files ?? []) assets[file] = await read(`${paths.playbook}${file}`);
  return Object.keys(assets).length === 0 ? rig : { ...rig, assets };
}

/**
 * PR の head を置いた sandbox で、その head の rig の setup、確かめ、動作確認の手順を流し、PR に載せる本文を返す。charter は
 * ブラウザで歩く人の確かめなので流さず、流さなかったと書く。
 */
export async function tryRig(env: ExecutionEnv, repo: string, sha: string, context: Context): Promise<{ readonly passed: boolean; readonly body: string }> {
  const rig = await rigFromWorktree(env, repo, context);
  const lines = [triedMark(sha), `The judge ran this pull request's rig and playbook at ${sha.slice(0, 12)} in a fresh sandbox of the ${rig.pool ?? "default"} pool.`];
  let failed = false;
  for (const command of rig.setup) {
    const result = await sh(env, command, context);
    if (result.exitCode === 0) continue;
    lines.push("", `Setup failed: \`${command}\` exited ${result.exitCode}.`, "```", tail(result.output, 1500), "```");
    return { passed: false, body: lines.join("\n") };
  }
  const verified = await verifyRig(env, rig, context, { playbook: true });
  lines.push("", "Checks:");
  // outputs は流した確かめのすべて。単体テストが落ちると結合テストは流れないので、流れなかったものも書く。
  const ran = new Set(verified.outputs.map((o) => o.name));
  for (const check of verified.rig.checks) {
    const seen = verified.outputs.find((o) => o.name === check.name);
    if (seen === undefined) lines.push(`- ${check.name}: not run (\`${check.command}\`)`);
    else if (seen.result.exitCode === 0) lines.push(`- ${check.name}: passed (\`${check.command}\`)`);
    else {
      failed = true;
      lines.push(`- ${check.name}: failed with exit ${seen.result.exitCode} (\`${check.command}\`)`, "```", tail(seen.result.output, 1500), "```");
    }
  }
  for (const { name, result } of verified.checks.filter((c) => !ran.has(c.name))) {
    failed = true;
    lines.push(`- ${name}: failed`, "```", tail(result.output, 1500), "```");
  }
  const steps = verified.rig.playbook ?? [];
  lines.push("", `Playbook steps: ${steps.length - verified.playbook.length} of ${steps.length} passed.`);
  for (const failure of verified.playbook) {
    failed = true;
    lines.push("```", tail(failure, 1500), "```");
  }
  if (verified.skipped.length > 0) lines.push("", `Not run, because their \`when\` does not hold on this head: ${verified.skipped.join(", ")}.`);
  const charters = verified.rig.explore ?? [];
  if (charters.length > 0) lines.push("", `Charters apply but are walked in the browser by the builder and the judge on product pull requests, not here: ${charters.map((c) => c.name).join(", ")}.`);
  return { passed: !failed, body: lines.join("\n") };
}
