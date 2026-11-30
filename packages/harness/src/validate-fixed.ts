import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DirectoryObjectStore } from "@formica/adapters";
import { checkFixedLayer } from "./fixed-check.ts";
import { parseRigManifest, unlistedPlaybookFiles } from "@formica/core";

// 道具が無くて起こせなかったときは、stdout と stderr が無い。そのときは理由を stderr に入れて、問題として返す。
const run = (command: string, args: readonly string[]) => {
  const result = spawnSync(command, args, { encoding: "utf8" });
  if (result.error === undefined) return result;
  return { status: 1, stdout: "", stderr: `${command} could not run: ${result.error.message}` };
};

/**
 * 製品のリポジトリの .formica を、formica のイメージに入ったその版の schema と道具で確かめる。rules.cue を確かめて rules.json に
 * 書き出し、rig を CUE の schema に照らし、採用条件の Rego の試験と、置いてあれば lint/ の Rego の試験と厳しい検査を流し、harness が開くときに拒むものを探し、tenets.md が formica の
 * 信条と同じかを見る。見つけた問題を返す。採点のベンチマークは運用者の手元の instance のディレクトリにあるので、benchmark にその
 * ディレクトリを渡したときだけ一緒に確かめる。製品のリポジトリの CI は渡さない。
 */
export function validateFixedLayer(dir: string, options: { readonly formicaRepo: string; readonly root?: string; readonly benchmark?: string }): Promise<string[]> {
  const root = options.root ?? fileURLToPath(new URL("../../../", import.meta.url));
  const schema = join(root, "fixed-layer/schema");
  const problems: string[] = [];
  const vet = run("cue", ["vet", "-c", join(schema, "rules.cue"), join(dir, "rules.cue")]);
  if (vet.status !== 0) problems.push(`rules.cue: ${(vet.stderr || vet.stdout).trim()}`);
  else {
    const exported = run("cue", ["export", "-e", "rules", join(schema, "rules.cue"), join(dir, "rules.cue")]);
    if (exported.status === 0) writeFileSync(join(dir, "rules.json"), exported.stdout);
    else problems.push(`rules.cue: ${exported.stderr.trim()}`);
  }
  const rigs = join(dir, "rigs");
  for (const file of existsSync(rigs) ? readdirSync(rigs).filter((f) => f.endsWith(".json")) : []) {
    const checked = run("cue", ["vet", "-c", "-d", "#Rig", join(schema, "rig.cue"), join(rigs, file)]);
    if (checked.status !== 0) problems.push(`rigs/${file}: ${(checked.stderr || checked.stdout).trim()}`);
    else {
      try {
        for (const path of unlistedPlaybookFiles(parseRigManifest(JSON.parse(readFileSync(join(rigs, file), "utf8"))))) problems.push(`rigs/${file} runs $FORMICA_PLAYBOOK/${path}, but files does not list it, so no sandbox gets it`);
      } catch (error) {
        problems.push(`rigs/${file}: ${(error as Error).message}`);
      }
    }
  }
  if (existsSync(join(dir, "adoption"))) {
    const tested = run("opa", ["test", join(dir, "adoption")]);
    if (tested.status !== 0) problems.push(`adoption: ${(tested.stdout || tested.stderr).trim()}`);
  }
  // spec と plan と judge の tenets の lint は置かなくてもよい。置いたなら、試験を流し、厳しい検査で書き損じを先に見つける。
  // harness は lint/ の決まりが評価できなければ spec も plan も書かず、judge は判定を記録しないので、壊れた決まりは仕事を止める。
  if (existsSync(join(dir, "lint"))) {
    const tested = run("opa", ["test", join(dir, "lint")]);
    if (tested.status !== 0) problems.push(`lint: ${(tested.stdout || tested.stderr).trim()}`);
    const checked = run("opa", ["check", "--strict", join(dir, "lint")]);
    if (checked.status !== 0) problems.push(`lint: ${(checked.stderr || checked.stdout).trim()}`);
  }
  const tenets = join(root, "docs/tenets.md");
  if (existsSync(tenets) && (!existsSync(join(dir, "tenets.md")) || readFileSync(tenets, "utf8") !== readFileSync(join(dir, "tenets.md"), "utf8"))) {
    problems.push("tenets.md differs from formica's tenets of this version; copy them from the formica image");
  }
  const benchmark = options.benchmark === undefined ? ("skip" as const) : new DirectoryObjectStore(options.benchmark);
  return checkFixedLayer(new DirectoryObjectStore(dir), { formicaRepo: options.formicaRepo, benchmark }).then((found) => [...problems, ...found]);
}
