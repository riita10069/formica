// formica を別の Project に当てるための雛形を書き出す。formica のリポジトリは clone も fork もしない。書き出すのは二つの場所で、
// 一つは運用者の手元の instance のディレクトリ (Terraform の root、deploy の設定、導入の script、sandbox のイメージ、採点のベンチマーク)、
// もう一つは固定層を持つ製品のリポジトリの .formica と、それを守る CODEOWNERS と CI。instance のディレクトリはどの git にも置かない。
// 雛形は formica のイメージの中の、その版の固定層の例と雛形と manifest から作り、Terraform は版の ref で formica の module を読む。
// 使い方: harness のイメージで init <instance のディレクトリ> --products <owner/repo,...> --formica-repo <owner/repo> --org <owner>
//         --version <ref> [--product-dir <固定層を持つ製品のリポジトリの checkout>] [--code-owner <@user か @org/team>]
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface InitOptions {
  /** formica のファイルの置き場。イメージでは /app、手元ではこのリポジトリ。 */
  readonly root?: string;
  /** 運用者の手元の instance のディレクトリ。 */
  readonly out: string;
  /**
   * 固定層を持つ製品のリポジトリの checkout。.formica と、その守りの CODEOWNERS と CI を書く。省けば instance のディレクトリの
   * product/ に書き、運用者が製品のリポジトリに写す。製品が二つ以上なら、一つ目の製品のリポジトリが全部の製品の固定層を持つ。
   */
  readonly productDir?: string;
  /** 製品のリポジトリ。owner/repo。 */
  readonly products: readonly string[];
  /** 不具合を報告し、Meta が直す formica のリポジトリ。 */
  readonly formicaRepo: string;
  /** formica の版。イメージの tag と、Terraform の module の ref に使う。 */
  readonly version: string;
  /** 製品のリポジトリを持つ GitHub の organization か利用者。 */
  readonly org: string;
  /**
   * 固定層の変更を承認する人間の Code Owner。@user か @org/team。省けば @<org>/formica-maintainers。置き換えずに雛形の名前を残すと、
   * GitHub はそれを Code Owner と扱わず、固定層の守りが外れる。
   */
  readonly codeOwner?: string;
  /** formica の release のイメージの置き場。instance の ECR に写す元。 */
  readonly registry?: string;
  readonly region?: string;
  readonly name?: string;
}

const REPO = /^[\w.-]+\/[\w.-]+$/;
const slug = (repo: string) => repo.replace("/", "__");

const defaultRoot = () => fileURLToPath(new URL("../../../", import.meta.url));

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  // 導入の script は Getting Started のとおり scripts/deploy.sh と直に流すので、流せる形で書く。deploy.sh も temporal.sh を直に呼ぶ。
  writeFileSync(path, text, path.endsWith(".sh") ? { mode: 0o755 } : {});
}

/** formica の module の output の名前。render は Terraform の root の output を名前で読むので、root に出し直す。 */
export function moduleOutputs(root: string): string[] {
  const text = readFileSync(join(root, "terraform/outputs.tf"), "utf8");
  return [...text.matchAll(/^output "([a-z0-9_]+)"/gm)].map((m) => m[1]!);
}

const SCRIPTS = ["cluster.sh", "kube-tunnel.sh", "dev-secrets.mjs", "keda-values.yaml", "mirror-images.sh", "deploy.sh", "temporal.sh", "temporal-values.yaml"];

/**
 * instance のディレクトリの scripts/ と、その script が読む controller の版を、この版のもので書き直す。init は新しいディレクトリに
 * しか書かないので、版を上げるときはこれで導入の script をこの版にそろえる。deploy/instance.json と benchmark/ には触れない。
 */
export function refreshScripts(options: { readonly root?: string; readonly out: string }): string[] {
  const root = options.root ?? defaultRoot();
  const written: string[] = [];
  for (const script of SCRIPTS) {
    const text = readFileSync(join(root, "tools/install", script), "utf8").replace('cd "$(dirname "$0")/../.."', 'cd "$(dirname "$0")/.."').replaceAll("tools/install/", "scripts/");
    write(join(options.out, "scripts", script), text);
    written.push(`scripts/${script}`);
  }
  write(join(options.out, "deploy/crds/third-party/VERSIONS"), readFileSync(join(root, "deploy/crds/third-party/VERSIONS"), "utf8"));
  written.push("deploy/crds/third-party/VERSIONS");
  return written;
}

/**
 * 書き出したファイルの一覧を返す。instance のディレクトリのファイルはそのまま、製品のリポジトリのファイルは product: を付けて並べる。
 * もうある instance のディレクトリと、もう .formica のある製品のリポジトリには書かない。
 */
export function initInstance(options: InitOptions): string[] {
  const root = options.root ?? defaultRoot();
  for (const repo of [...options.products, options.formicaRepo]) if (!REPO.test(repo)) throw new Error(`${repo} is not owner/repo`);
  if (options.products.length === 0) throw new Error("name at least one product repository with --products");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(options.org)) throw new Error(`${options.org} is not a GitHub owner; name the one that holds the product repositories with --org`);
  if (!/^[A-Za-z0-9._-]+$/.test(options.version)) throw new Error(`${options.version} is not a version`);
  const codeOwner = options.codeOwner ?? `@${options.org}/formica-maintainers`;
  if (!/^@[A-Za-z0-9-]+(?:\/[A-Za-z0-9._-]+)?$/.test(codeOwner)) throw new Error(`${codeOwner} is not a GitHub user or team; name it as @user or @org/team with --code-owner`);
  const product = options.productDir ?? join(options.out, "product");
  if (existsSync(join(options.out, "infra/main.tf"))) throw new Error(`${options.out} already has infra/main.tf; init only writes a new instance directory`);
  if (existsSync(join(product, ".formica"))) throw new Error(`${product} already has a .formica; init only writes a new fixed layer`);
  const name = options.name ?? "formica";
  const region = options.region ?? "ap-northeast-1";
  const registry = options.registry ?? "ghcr.io/riita10069/formica";
  const written: string[] = [];
  const put = (rel: string, text: string) => {
    write(join(options.out, rel), text);
    written.push(rel);
  };
  const putProduct = (rel: string, text: string) => {
    write(join(product, rel), text);
    written.push(`product:${rel}`);
  };
  const substitute = (text: string) =>
    text.replaceAll("<formica-repo>", options.formicaRepo).replaceAll("riita10069/formica", options.formicaRepo).replaceAll("<formica-version>", options.version).replaceAll("<formica-registry>", registry).replaceAll("<owner>", options.org).replaceAll("<code-owner>", codeOwner);

  // 固定層は、その版の例から始める。例の製品の rig と tenets は製品の名前で写し、人間が書き直す。採点のベンチマークは builder に
  // 読ませないので、製品のリポジトリには写さず、instance のディレクトリに写す。
  const examples = join(root, "fixed-layer/examples");
  cpSync(examples, join(product, ".formica"), { recursive: true, filter: (src) => !src.includes("__pycache__") && !/\/(rigs|tenets|playbooks)\/acme__/.test(src) && !src.endsWith("rules.json") && !/\/examples\/benchmark(\/|$)/.test(src) });
  cpSync(join(examples, "benchmark"), join(options.out, "benchmark"), { recursive: true, filter: (src) => !src.includes("__pycache__") });
  // 製品の tenets は人間だけが書く。雛形は置かず、validate-fixed-layer が無いことを知らせる。書くまで、formica はその製品の仕事を始めない。
  for (const repo of options.products) {
    const rig = JSON.parse(readFileSync(join(examples, "rigs/acme__shop.json"), "utf8")) as Record<string, unknown>;
    putProduct(`.formica/rigs/${slug(repo)}.json`, `${JSON.stringify({ ...rig, name: repo.split("/")[1] }, null, 2)}\n`);
  }
  // allowlist は製品と formica のリポジトリにする。人や Slack の channel は、人間が書き直す。人に回すパスは、例のパスを製品ごとに
  // 写す。例の製品の名前のまま残すと、どの製品にも当たらず、人に回すはずの PR を judge が approve する。
  const example = readFileSync(join(examples, "rules.cue"), "utf8");
  const reviewed = /humanReview: \[\{repo: "acme\/shop", paths: (\[[^\]]*\])\}\]/.exec(example)?.[1];
  if (reviewed === undefined) throw new Error("the example rules.cue has no humanReview for acme/shop to copy");
  const rules = example
    .replace(/repos: \[[^\]]*\]/, `repos: [${[...options.products, options.formicaRepo].map((r) => `"${r}"`).join(", ")}]`)
    .replace(/humanReview: \[\{repo: "acme\/shop", paths: \[[^\]]*\]\}\]/, `humanReview: [${options.products.map((r) => `{repo: "${r}", paths: ${reviewed}}`).join(", ")}]`);
  putProduct(".formica/rules.cue", rules);
  for (const rel of readdirSync(join(product, ".formica"), { recursive: true }) as string[]) if (!written.includes(`product:.formica/${rel}`)) written.push(`product:.formica/${rel}`);
  for (const rel of readdirSync(join(options.out, "benchmark"), { recursive: true }) as string[]) written.push(`benchmark/${rel}`);
  // 版は二つの場所に書く。instance のディレクトリの版は deploy.sh と mirror-images.sh が cluster に入れる版で、製品のリポジトリの版は
  // 固定層の CI が確かめに使う版。版を上げるときは両方を書き換える。
  put(".formica-version", `${options.version}\n${registry}\n`);
  putProduct(".formica-version", `${options.version}\n${registry}\n`);

  // Terraform は formica の module を版の ref で読む。formica のリポジトリを手元に持たない。state は bootstrap が作る S3 の bucket に置く。
  const source = `git::https://github.com/${options.formicaRepo}.git//terraform?ref=${options.version}`;
  put(
    "infra/main.tf",
    [
      `# formica の基盤。formica の module を版の ref で読み、上げるときは ref を書き換える。state は S3 の bucket に置く。`,
      `terraform {`,
      `  required_version = ">= 1.10.0"`,
      `  backend "s3" {}`,
      `}`,
      ``,
      `module "formica" {`,
      `  source = "${source}"`,
      ``,
      `  name                         = "${name}"`,
      `  region                       = "${region}"`,
      `  cluster_admin_principals     = var.cluster_admin_principals`,
      `  image_push_principals        = var.image_push_principals`,
      `  fixed_layer_apply_principals = var.fixed_layer_apply_principals`,
      `  enable_operator_bastion      = true`,
      `}`,
      ``,
      ...["cluster_admin_principals", "image_push_principals", "fixed_layer_apply_principals"].map((v) => `variable "${v}" {\n  type = list(string)\n}\n`),
    ].join("\n"),
  );
  put("infra/outputs.tf", `${moduleOutputs(root).map((o) => `output "${o}" {\n  value = module.formica.${o}\n}`).join("\n\n")}\n`);
  put("infra/terraform.tfvars.example", readFileSync(join(root, "terraform/dev.tfvars.example"), "utf8"));
  put("infra/backend.tfbackend.example", `# infra/bootstrap の出力の bucket と、この instance の state の key。\nbucket       = "<state bucket>"\nkey          = "${name}/terraform.tfstate"\nregion       = "${region}"\nuse_lockfile = true\n`);
  put("infra/bootstrap/main.tf", `# Terraform の state を置く S3 の bucket。最初に一度だけ apply する。\n# この root の state だけは手元に置き、bucket ができたら infra と infra/benchmark の backend に書く。\nmodule "bootstrap" {\n  source = "git::https://github.com/${options.formicaRepo}.git//terraform/bootstrap?ref=${options.version}"\n  name   = "${name}"\n  region = "${region}"\n}\n\noutput "state_bucket" {\n  value = module.bootstrap.bucket\n}\n`);
  put("infra/benchmark/main.tf", `# 採点のベンチマークを固定層の bucket に置く。benchmark/** だけを置き、製品のリポジトリの CI が置く .formica の key には触れない。\n# 運用者が固定層の apply role を引き受けて apply する。state は S3 の bucket に置く。\nterraform {\n  backend "s3" {}\n}\n\nvariable "fixed_bucket" { type = string }\nvariable "apply_role_arn" { type = string }\n\nmodule "benchmark" {\n  source         = "git::https://github.com/${options.formicaRepo}.git//terraform/fixed-layer?ref=${options.version}"\n  source_dir     = "\${path.root}/../.."\n  include        = ["benchmark/**"]\n  region         = "${region}"\n  fixed_bucket   = var.fixed_bucket\n  apply_role_arn = var.apply_role_arn\n}\n`);

  // manifest に渡す instance の設定。イメージの tag は formica の版にそろえる。
  put("deploy/instance.json", `${JSON.stringify({ formicaRepo: options.formicaRepo, tags: { harness: options.version, sandbox: options.version, operator: options.version, evaluator: options.version }, pools: {} }, null, 2)}\n`);

  // 運用者の手元で流す導入の script。この版のイメージから写し、instance のディレクトリの根から読むように直す。
  written.push(...refreshScripts({ root, out: options.out }));

  // instance のディレクトリの README と製品の sandbox のイメージの雛形、製品のリポジトリの固定層を守る CODEOWNERS と CI。
  const copy = (templates: string, into: (rel: string, text: string) => void, rename: (rel: string) => string = (r) => r) => {
    for (const rel of readdirSync(templates, { recursive: true }) as string[]) {
      const src = join(templates, rel);
      if (statIsDir(src)) continue;
      into(rename(rel), substitute(readFileSync(src, "utf8")));
    }
  };
  copy(join(root, "fixed-layer/templates/ops"), put);
  // 製品のリポジトリにもう CODEOWNERS があれば、固定層の行を後ろに足す。CODEOWNERS は後ろの行が勝つので、固定層の守りが効く。
  const owners = join(product, ".github/CODEOWNERS");
  const before = existsSync(owners) ? `${readFileSync(owners, "utf8").replace(/\n*$/, "")}\n\n` : "";
  copy(join(root, "fixed-layer/templates/product"), (rel, text) => putProduct(rel, rel === ".github/CODEOWNERS" ? before + text : text), (rel) => (rel === "README.md" ? ".formica/README.md" : rel));
  return written.sort();
}

function statIsDir(path: string): boolean {
  try {
    readdirSync(path);
    return true;
  } catch {
    return false;
  }
}
