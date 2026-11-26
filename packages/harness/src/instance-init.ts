// formica を別の Project に当てるための instance のリポジトリの雛形を書き出す。formica のリポジトリは clone も fork もしない。
// 雛形は formica のイメージの中の、その版の固定層の例と雛形と manifest から作り、Terraform は版の ref で formica の module を読む。
// 使い方: harness のイメージで init <書き出す先> --owner <org> --products <owner/repo,...> --formica-repo <owner/repo> --version <ref>
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export interface InitOptions {
  /** formica のファイルの置き場。イメージでは /app、手元ではこのリポジトリ。 */
  readonly root?: string;
  readonly out: string;
  /** 製品のリポジトリ。owner/repo。 */
  readonly products: readonly string[];
  /** 不具合を報告し、Meta が直す formica のリポジトリ。 */
  readonly formicaRepo: string;
  /** formica の版。イメージの tag と、Terraform の module の ref に使う。 */
  readonly version: string;
  /**
   * instance のリポジトリを置く GitHub の organization。CODEOWNERS の持ち主は、その organization の formica-maintainers と
   * product-owners の team になる。置き換えずに雛形の名前を残すと、GitHub はそれを Code Owner と扱わず、固定層の守りが外れる。
   */
  readonly org: string;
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
 * instance のリポジトリの scripts/ と、その script が読む controller の版を、この版のもので書き直す。init は新しいリポジトリに
 * しか書かないので、版を上げるときはこれで導入の script をこの版にそろえる。.formica と deploy/instance.json には触れない。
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

/** 書き出したファイルの一覧を返す。もうある instance のリポジトリには書かない。 */
export function initInstance(options: InitOptions): string[] {
  const root = options.root ?? defaultRoot();
  for (const repo of [...options.products, options.formicaRepo]) if (!REPO.test(repo)) throw new Error(`${repo} is not owner/repo`);
  if (options.products.length === 0) throw new Error("name at least one product repository with --products");
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/.test(options.org)) throw new Error(`${options.org} is not a GitHub organization; name the one that holds the instance repository with --org`);
  if (!/^[A-Za-z0-9._-]+$/.test(options.version)) throw new Error(`${options.version} is not a version`);
  if (existsSync(join(options.out, ".formica"))) throw new Error(`${options.out} already has a .formica; init only writes a new instance repository`);
  const name = options.name ?? "formica";
  const region = options.region ?? "ap-northeast-1";
  const registry = options.registry ?? "ghcr.io/riita10069/formica";
  const written: string[] = [];
  const put = (rel: string, text: string) => {
    write(join(options.out, rel), text);
    written.push(rel);
  };

  // 固定層は、その版の例から始める。例の製品の rig と tenets は製品の名前で写し、人間が書き直す。
  const examples = join(root, "fixed-layer/examples");
  cpSync(examples, join(options.out, ".formica"), { recursive: true, filter: (src) => !src.includes("__pycache__") && !/\/(rigs|tenets|playbooks)\/acme__/.test(src) && !src.endsWith("rules.json") });
  // 製品の tenets は人間だけが書く。雛形は置かず、validate-fixed-layer が無いことを知らせる。書くまで、formica はその製品の仕事を始めない。
  for (const product of options.products) {
    const rig = JSON.parse(readFileSync(join(examples, "rigs/acme__shop.json"), "utf8")) as Record<string, unknown>;
    put(`.formica/rigs/${slug(product)}.json`, `${JSON.stringify({ ...rig, name: product.split("/")[1] }, null, 2)}\n`);
  }
  // allowlist は製品と formica のリポジトリにする。人や Slack の channel は、人間が書き直す。人に回すパスは、例のパスを製品ごとに
  // 写す。例の製品の名前のまま残すと、どの製品にも当たらず、人に回すはずの PR を judge が approve する。
  const example = readFileSync(join(examples, "rules.cue"), "utf8");
  const reviewed = /humanReview: \[\{repo: "acme\/shop", paths: (\[[^\]]*\])\}\]/.exec(example)?.[1];
  if (reviewed === undefined) throw new Error("the example rules.cue has no humanReview for acme/shop to copy");
  const rules = example
    .replace(/repos: \[[^\]]*\]/, `repos: [${[...options.products, options.formicaRepo].map((r) => `"${r}"`).join(", ")}]`)
    .replace(/humanReview: \[\{repo: "acme\/shop", paths: \[[^\]]*\]\}\]/, `humanReview: [${options.products.map((r) => `{repo: "${r}", paths: ${reviewed}}`).join(", ")}]`);
  put(".formica/rules.cue", rules);
  for (const rel of readdirSync(join(options.out, ".formica"), { recursive: true }) as string[]) if (!written.includes(`.formica/${rel}`)) written.push(`.formica/${rel}`);

  // Terraform は formica の module を版の ref で読む。formica のリポジトリを手元に持たない。
  const source = `git::https://github.com/${options.formicaRepo}.git//terraform?ref=${options.version}`;
  put(
    "infra/main.tf",
    [
      `# formica の基盤。formica の module を版の ref で読み、上げるときは ref を書き換える。`,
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
  put("infra/bootstrap/main.tf", `# Terraform の state を置く S3 の bucket。最初に一度だけ apply する。\n# state はこの root の手元に置き、bucket ができたら infra の backend に書く。\nmodule "bootstrap" {\n  source = "git::https://github.com/${options.formicaRepo}.git//terraform/bootstrap?ref=${options.version}"\n  name   = "${name}"\n  region = "${region}"\n}\n\noutput "state_bucket" {\n  value = module.bootstrap.bucket\n}\n`);
  put("infra/fixed-layer/main.tf", `# .formica を固定層の S3 の bucket に置く。CI が apply role で apply する。\nterraform {\n  backend "s3" {}\n}\n\nvariable "fixed_bucket" { type = string }\nvariable "apply_role_arn" { type = string }\n\nmodule "fixed_layer" {\n  source         = "git::https://github.com/${options.formicaRepo}.git//terraform/fixed-layer?ref=${options.version}"\n  source_dir     = "\${path.root}/../../.formica"\n  region         = "${region}"\n  fixed_bucket   = var.fixed_bucket\n  apply_role_arn = var.apply_role_arn\n}\n`);

  // manifest に渡す instance の設定。イメージの tag は formica の版にそろえる。
  put("deploy/instance.json", `${JSON.stringify({ formicaRepo: options.formicaRepo, tags: { harness: options.version, sandbox: options.version, operator: options.version, evaluator: options.version }, pools: {} }, null, 2)}\n`);
  put(".formica-version", `${options.version}\n${registry}\n`);

  // 運用者の手元で流す導入の script。この版のイメージから写し、instance のリポジトリの根から読むように直す。
  written.push(...refreshScripts({ root, out: options.out }));

  // instance のリポジトリの CI と、製品の sandbox のイメージの雛形。
  const templates = join(root, "fixed-layer/templates/instance");
  for (const rel of readdirSync(templates, { recursive: true }) as string[]) {
    const src = join(templates, rel);
    if (readdirSync(dirname(src)).length === 0 || !existsSync(src) || statIsDir(src)) continue;
    const text = readFileSync(src, "utf8").replaceAll("<formica-repo>", options.formicaRepo).replaceAll("riita10069/formica", options.formicaRepo).replaceAll("<formica-version>", options.version).replaceAll("<formica-registry>", registry).replaceAll("<owner>", options.org);
    put(rel, text);
  }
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
