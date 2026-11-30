import { parseFixedLayerRules, parseRigManifest, textOf, unlistedPlaybookFiles, type ObjectStore } from "@formica/core";
import { loadPolicySchema, TrustPolicy } from "@formica/policy";
import { loadRules } from "./extensions/rules.ts";
import { CASE_SCENARIOS } from "./loops/scorer.ts";
import { TOOL_CATALOG } from "./catalog.ts";
import { productTenetsKey } from "./extensions/tenets.ts";
import { FIXED_PROMPT_ROLES, playbookKey } from "./roles/common.ts";

/**
 * 固定層が harness の読める形かを確かめ、見つけた誤りを返す。固定層を持つ製品のリポジトリの CI が、S3 に置く前に .formica に向けて
 * 流す。harness が開くときや仕事を始めるときに拒むもの (規則、信頼ポリシー、固定層の prompt、allowlist のリポジトリの rig と
 * tenets) は、ここで先に見つける。
 *
 * 採点のベンチマークは builder に読ませないので、製品のリポジトリには無く、運用者の手元の instance のディレクトリにある。benchmark に
 * その置き場を渡せばベンチマークも確かめ、skip を渡せば確かめない。省けば固定層そのものから読む。
 */
export async function checkFixedLayer(fixed: ObjectStore, options: { readonly formicaRepo?: string; readonly benchmark?: ObjectStore | "skip" } = {}): Promise<string[]> {
  const problems: string[] = [];
  const text = async (key: string) => textOf(await fixed.get(key));
  const required = async (key: string) => {
    const value = await text(key);
    if (value === undefined || value.trim() === "") problems.push(`${key} is missing or empty`);
    return value;
  };
  let rules;
  try {
    rules = parseFixedLayerRules((await text("rules.json")) ?? "");
  } catch (error) {
    problems.push(`rules.json: ${(error as Error).message}`);
  }
  // 人に回すパスは allowlist のリポジトリにだけ書く。ほかのリポジトリの名前のままだと、どの PR にも当たらず、judge が approve する。
  for (const entry of rules?.humanReview ?? []) {
    if (!(rules?.allowlist.repos ?? []).includes(entry.repo)) problems.push(`rules.json: humanReview names ${entry.repo}, which is not in the allowlist, so no pull request is sent to a human for it`);
  }
  const policies = await required("policy/trust.cedar");
  if (rules !== undefined && policies !== undefined) {
    try {
      TrustPolicy.load({ policies, schema: await loadPolicySchema(), rules, tools: TOOL_CATALOG });
    } catch (error) {
      problems.push(`policy/trust.cedar: ${(error as Error).message}`);
    }
  }
  for (const doc of ["vision.md", "constitution.md", "tenets.md", "adoption/outer.rego", "adoption/meta.rego", "prices.json"]) await required(doc);
  // lint/ は置かなくてもよい。置いたときは、harness が読む名前の Rego だけにする。ほかの名前のファイルは harness が読まず、
  // 書いた人の思う決まりが効かない。中身の試験と検査は validate-fixed-layer が opa で流す。
  for (const key of await fixed.list("lint/")) {
    const name = key.slice("lint/".length);
    if (!/^[\w.-]+\.rego$/.test(name)) problems.push(`${key}: lint/ holds only Rego files named like spec.rego, plan.rego, review.rego and their _test.rego`);
  }
  // 書き込みの決まりは、壊れていれば harness が読み直しのたびに捨てる。置く前に、どの決まりが読めないかを示す。
  try {
    await loadRules(fixed);
  } catch (error) {
    problems.push(`rules/: ${(error as Error).message}`);
  }
  for (const role of FIXED_PROMPT_ROLES) await required(`prompts/${role}.md`);
  for (const role of ["judge", "qa"]) await required(`prompts/${role}-colleague.md`);
  // formica が開発する製品には、必ず tenets がある。どの役割もそれを最優先に守るので、書かれていない製品では仕事を始めさせない。
  for (const repo of rules?.allowlist.repos ?? []) {
    if (repo === options.formicaRepo) continue;
    const tenets = await text(productTenetsKey(repo));
    if (tenets === undefined || tenets.trim() === "") problems.push(`${productTenetsKey(repo)} is missing; every product formica builds needs its tenets`);
  }
  for (const repo of rules?.allowlist.repos ?? []) {
    // formica 自身のリポジトリの rig は、Meta の改善役が読む rigs/formica.json に置く。
    const key = repo === options.formicaRepo ? "rigs/formica.json" : `rigs/${repo.replace("/", "__")}.json`;
    const raw = await text(key);
    if (raw === undefined) {
      problems.push(`${key} is missing; the roles do not work on ${repo} without a rig`);
      continue;
    }
    try {
      const rig = parseRigManifest(JSON.parse(raw));
      // Meta は formica の rig の確かめを、モデルが sandbox の bash で流す。playbook の file を置く道具も FORMICA_PLAYBOOK も無いので、
      // file を名指す確かめは Meta の sandbox で必ず落ちる。CI を通してから毎週落ちるより、ここで断る。
      if (repo === options.formicaRepo && (rig.files ?? []).length > 0) problems.push(`${key} names playbook files, but the Meta loop's sandbox does not get them; run formica's checks from its own repository`);
      // rig が sandbox に入れる playbook の file は、固定層に無ければ builder も judge も確かめを始められない。
      for (const file of rig.files ?? []) {
        if ((await text(playbookKey(repo, file))) === undefined) problems.push(`${key} names ${file}, but ${playbookKey(repo, file)} is missing`);
      }
      for (const path of unlistedPlaybookFiles(rig)) problems.push(`${key} runs $FORMICA_PLAYBOOK/${path}, but files does not list it, so no sandbox gets it`);
    } catch (error) {
      problems.push(`${key}: ${(error as Error).message}`);
    }
  }
  // Outer の評価は benchmark の case を流し、回帰 scenario も case のあるリポジトリの main でだけ流す。case が allowlist の外の
  // リポジトリを名指すか、製品に case が一つも無ければ、回帰 scenario が数に入らず、Outer はどの候補も採らない。
  if (options.benchmark === "skip") return problems;
  const bench = options.benchmark ?? fixed;
  const cases = textOf(await bench.get("benchmark/cases.json"));
  const products = (rules?.allowlist.repos ?? []).filter((repo) => repo !== options.formicaRepo);
  if (cases === undefined && products.length > 0) problems.push("benchmark/cases.json is missing; Outer Loop cannot count any product's regression scenarios without cases");
  if (cases !== undefined) {
    try {
      const listed = JSON.parse(cases) as { repo: string; fixture: string; scenarios: string }[];
      for (const product of products) {
        if (!listed.some((c) => c.repo === product)) problems.push(`benchmark/cases.json has no case for ${product}; Outer Loop cannot count its regression scenarios without one`);
      }
      for (const c of listed) {
        if (rules !== undefined && !rules.allowlist.repos.includes(c.repo)) problems.push(`benchmark/cases.json: the case of ${c.repo} names a repository that is not in the allowlist`);
        if ((await bench.list(`${c.fixture}/`)).length === 0) problems.push(`benchmark/cases.json: the fixture ${c.fixture} of ${c.repo} is empty`);
        if (!CASE_SCENARIOS.test(c.scenarios)) problems.push(`benchmark/cases.json: the scenarios of ${c.repo} must be one directory under benchmark/scenarios/, not ${c.scenarios}`);
        else if ((await bench.list(`${c.scenarios}/`)).length === 0) problems.push(`benchmark/cases.json: the scenarios ${c.scenarios} of ${c.repo} are empty`);
      }
    } catch (error) {
      problems.push(`benchmark/cases.json: ${(error as Error).message}`);
    }
  }
  return problems;
}
