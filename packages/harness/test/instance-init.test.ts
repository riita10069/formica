import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { initInstance, moduleOutputs, refreshScripts } from "../src/instance-init.ts";
import { validateFixedLayer } from "../src/validate-fixed.ts";
import { ownedByCodeOwners } from "../src/roles/judge.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

describe("starting formica on another project", () => {
  it("writes the instance directory and the product repository's fixed layer from this version's files, without cloning or forking formica", () => {
    const out = mkdtempSync(join(tmpdir(), "instance-"));
    const product = mkdtempSync(join(tmpdir(), "product-"));
    // 製品のリポジトリにもう CODEOWNERS があれば、固定層の行を後ろに足す。
    mkdirSync(join(product, ".github"));
    writeFileSync(join(product, ".github/CODEOWNERS"), "/src/payments/ @acme/payments\n");
    const written = initInstance({ root, out, productDir: product, products: ["acme/web", "acme/api"], formicaRepo: "acme/formica", org: "acme", version: "v1.2.3", registry: "ghcr.io/acme/formica" });
    for (const file of ["product:.formica/rules.cue", "product:.formica/policy/trust.cedar", "product:.formica/prompts/judge.md", "product:.formica/rigs/acme__web.json", "product:.formica/rigs/acme__api.json", "product:.formica/README.md", "product:.formica-version", "product:.github/workflows/formica-fixed-layer.yml", "product:.github/CODEOWNERS", "infra/main.tf", "infra/outputs.tf", "infra/bootstrap/main.tf", "infra/benchmark/main.tf", "deploy/instance.json", "benchmark/cases.json", "sandbox/Dockerfile", "README.md", "scripts/cluster.sh", "scripts/deploy.sh", "scripts/mirror-images.sh"]) {
      expect(written, file).toContain(file);
    }
    // 採点のベンチマークは builder が読める製品のリポジトリに置かず、instance のディレクトリにだけ置く。
    expect(existsSync(join(product, ".formica/benchmark"))).toBe(false);
    expect(existsSync(join(out, "benchmark/scenarios"))).toBe(true);
    expect(readFileSync(join(out, "infra/benchmark/main.tf"), "utf8")).toContain('include        = ["benchmark/**"]');
    // 例の製品は写さず、製品の tenets は人間が書くまで置かない。
    expect(existsSync(join(product, ".formica/rigs/acme__shop.json"))).toBe(false);
    expect(existsSync(join(product, ".formica/tenets/acme__web.md"))).toBe(false);
    const rules = readFileSync(join(product, ".formica/rules.cue"), "utf8");
    expect(rules).toContain('repos: ["acme/web", "acme/api", "acme/formica"]');
    // 人に回すパスも製品ごとに写す。例の製品の名前のまま残すと、どの製品の PR も人に回らない。
    expect(rules).toContain('humanReview: [{repo: "acme/web", paths: ["products.json", ".github/**"]}, {repo: "acme/api", paths: ["products.json", ".github/**"]}]');
    expect(rules).not.toContain("acme/shop");
    // Terraform は版の ref で formica の module を読み、render が読む output をすべて root に出す。state は S3 に置く。
    const infra = readFileSync(join(out, "infra/main.tf"), "utf8");
    expect(infra).toContain('source = "git::https://github.com/acme/formica.git//terraform?ref=v1.2.3"');
    expect(infra).toContain('backend "s3" {}');
    const outputs = readFileSync(join(out, "infra/outputs.tf"), "utf8");
    for (const name of moduleOutputs(root)) expect(outputs, name).toContain(`value = module.formica.${name}`);
    expect(JSON.parse(readFileSync(join(out, "deploy/instance.json"), "utf8"))).toMatchObject({ formicaRepo: "acme/formica", tags: { harness: "v1.2.3", sandbox: "v1.2.3" } });
    // CI は formica を checkout せず、その版のイメージで確かめ、その版の module で benchmark の外を置く。
    const ci = readFileSync(join(product, ".github/workflows/formica-fixed-layer.yml"), "utf8");
    // OIDC の token は workflow 全体ではなく、使う job にだけ渡す。apply の job は main だけに deploy できる environment で動く。
    expect(ci).not.toMatch(/^permissions:\n(?: {2}.*\n)* {2}id-token: write/m);
    expect(ci).toMatch(/environment: fixed-layer\n {4}permissions:\n {6}contents: read\n {6}id-token: write/);
    expect(ci).not.toMatch(/repository: \$\{\{ vars\.FORMICA_REPO/);
    expect(ci).toContain("validate-fixed-layer /work --formica-repo \"acme/formica\"");
    expect(ci).toContain("git::https://github.com/acme/formica.git//terraform/fixed-layer?ref=");
    expect(ci).toContain('exclude        = ["benchmark/**"]');
    expect(readFileSync(join(out, "scripts/cluster.sh"), "utf8")).toContain('cd "$(dirname "$0")/.."');
    // 固定層と、固定層の CI と、版と、CODEOWNERS は、どれも人の Code Owner の承認を求める。もとの CODEOWNERS の行も残る。
    const owners = readFileSync(join(product, ".github/CODEOWNERS"), "utf8");
    for (const path of [".formica/rules.cue", ".formica-version", ".github/workflows/formica-fixed-layer.yml", ".github/CODEOWNERS"]) {
      expect(ownedByCodeOwners(owners, path), path).toBe(true);
    }
    expect(owners.startsWith("/src/payments/ @acme/payments\n")).toBe(true);
    // 持ち主は既定で製品の owner の team で、雛形の名前は残らない。残すと GitHub は Code Owner と扱わない。
    expect(owners).toContain("@acme/formica-maintainers");
    expect(owners).not.toContain("<");
    expect(() => initInstance({ root, out: join(out, "other"), products: ["acme/web"], formicaRepo: "acme/formica", org: "", version: "v1.2.3" })).toThrow(/--org/);
    expect(() => initInstance({ root, out: join(out, "other"), products: ["acme/web"], formicaRepo: "acme/formica", org: "acme", codeOwner: "acme team", version: "v1.2.3" })).toThrow(/--code-owner/);
    // もうある instance のディレクトリと、もう固定層のある製品のリポジトリには書かない。
    expect(() => initInstance({ root, out, products: ["acme/web"], formicaRepo: "acme/formica", org: "acme", version: "v1.2.3" })).toThrow(/already has infra/);
    expect(() => initInstance({ root, out: join(out, "fresh"), productDir: product, products: ["acme/web"], formicaRepo: "acme/formica", org: "acme", version: "v1.2.3" })).toThrow(/already has a .formica/);
  });

  it("names a person as the Code Owner when the product belongs to a user, and writes the product files into the instance directory when not told where the product is", () => {
    const out = mkdtempSync(join(tmpdir(), "instance-"));
    initInstance({ root, out, products: ["riita/web"], formicaRepo: "acme/formica", org: "riita", codeOwner: "@riita", version: "v1.2.3" });
    expect(readFileSync(join(out, "product/.github/CODEOWNERS"), "utf8")).toContain("/.formica/ @riita");
    expect(existsSync(join(out, "product/.formica/rules.cue"))).toBe(true);
  });

  it("validates the new fixed layer with this version's schema, and asks for the product tenets and benchmark cases a human has to write", async () => {
    const out = mkdtempSync(join(tmpdir(), "instance-"));
    const product = mkdtempSync(join(tmpdir(), "product-"));
    initInstance({ root, out, productDir: product, products: ["acme/web"], formicaRepo: "acme/formica", org: "acme", version: "v1.2.3" });
    // 製品のリポジトリの CI はベンチマークを持たないので確かめず、運用者は instance のディレクトリのベンチマークと一緒に確かめる。
    expect(await validateFixedLayer(join(product, ".formica"), { formicaRepo: "acme/formica", root })).toEqual(["tenets/acme__web.md is missing; every product formica builds needs its tenets"]);
    const before = await validateFixedLayer(join(product, ".formica"), { formicaRepo: "acme/formica", root, benchmark: out });
    expect(before).toEqual([
      "tenets/acme__web.md is missing; every product formica builds needs its tenets",
      "benchmark/cases.json has no case for acme/web; Outer Loop cannot count its regression scenarios without one",
      "benchmark/cases.json: the case of acme/shop names a repository that is not in the allowlist",
    ]);
    writeFileSync(join(product, ".formica/tenets/acme__web.md"), "Keep the checkout working on a phone.\n");
    // benchmark の case は製品ごとに人間が書く。例の case を製品の名前で書き直す。
    const cases = JSON.parse(readFileSync(join(out, "benchmark/cases.json"), "utf8")) as { repo: string }[];
    writeFileSync(join(out, "benchmark/cases.json"), JSON.stringify(cases.map((c) => ({ ...c, repo: "acme/web" }))));
    expect(await validateFixedLayer(join(product, ".formica"), { formicaRepo: "acme/formica", root, benchmark: out })).toEqual([]);
    expect(existsSync(join(product, ".formica/rules.json"))).toBe(true);
  }, 60_000);

  it("renders the manifests of this version from the instance's Terraform outputs", () => {
    const out = mkdtempSync(join(tmpdir(), "manifests-"));
    const instance = join(out, "instance.json");
    writeFileSync(instance, JSON.stringify({ formicaRepo: "acme/formica", tags: { harness: "v1.2.3", sandbox: "v1.2.3", operator: "v1.2.3", evaluator: "v1.2.3" }, pools: {} }));
    const result = spawnSync(process.execPath, [main, "render", join(root, "tools/manifests/terraform-output.example.json"), instance, join(out, "manifests")], { encoding: "utf8" });
    expect(result.status, result.stderr).toBe(0);
    expect(readFileSync(join(out, "manifests/kustomization.yaml"), "utf8")).toContain("resources");
    // harness の process を起こして全部の manifest を書き出すので、一つで二秒ほどかかり、make check の並びの中では五秒を越える。
  }, 30_000);

  it("deploys with one script: checks the database passwords, then the manifests, then Temporal of the same version, then waits for the search attributes", () => {
    const out = mkdtempSync(join(tmpdir(), "instance-"));
    initInstance({ root, out, products: ["acme/web"], formicaRepo: "acme/formica", org: "acme", version: "v1.2.3", registry: "ghcr.io/acme/formica" });
    // 手元に cluster は無いので、kubectl と finch と helm を、呼ばれた順を書き残す偽物にする。
    const bin = mkdtempSync(join(tmpdir(), "fake-bin-"));
    const calls = join(bin, "calls");
    for (const tool of ["kubectl", "helm", "sudo"]) {
      writeFileSync(join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> ${calls}\n`, { mode: 0o755 });
    }
    // Secrets Manager の偽物。SECRETS_READY が 1 のときだけ、Temporal のパスワードまでそろった値を返す。
    writeFileSync(join(bin, "aws"), `#!/bin/sh\n[ "$SECRETS_READY" = 1 ] || exit 254\ncase "$*" in *SecretString*) echo '{"app-password":"x","temporal-password":"y"}' ;; *) echo v1 ;; esac\n`, { mode: 0o755 });
    const outputs = join(out, "outputs.json");
    writeFileSync(outputs, JSON.stringify({ name: { value: "formica" }, region: { value: "ap-northeast-1" }, images: { value: { "temporal-server": "123.dkr.ecr/formica/temporal-server" } }, database_endpoint: { value: "db.example" } }));
    const deploy = (ready: string) => spawnSync("bash", [join(out, "scripts/deploy.sh"), outputs], { encoding: "utf8", env: { ...process.env, SECRETS_READY: ready, PATH: `${bin}:${process.env.PATH ?? ""}` } });
    // パスワードがそろっていなければ、cluster に何も入れずに止まり、足す命令を示す。
    const stopped = deploy("0");
    expect(stopped.status).toBe(1);
    expect(stopped.stderr).toContain("dev-secrets.mjs");
    expect(existsSync(calls)).toBe(false);
    const result = deploy("1");
    expect(result.status, result.stderr).toBe(0);
    const order = readFileSync(calls, "utf8").trim().split("\n");
    const at = (needle: string) => order.findIndex((line) => line.includes(needle));
    expect(at("render")).toBeGreaterThanOrEqual(0);
    // database の Job を本体より先に流し、終わるのを待ってから、管理者の秘密を写した namespace を消す。
    expect(at("kustomize")).toBeLessThan(at("wait --for=condition=complete job/formica-database-roles"));
    expect(order[at("kustomize")]).toContain("/database");
    expect(at("wait --for=condition=complete job/formica-database-roles")).toBeLessThan(order.findIndex((line, i) => i > at("wait --for=condition=complete job/formica-database-roles") && line.includes("delete namespace formica-database")));
    expect(at("wait --for=condition=complete job/formica-database-roles")).toBeLessThan(at("delete job formica-temporal-search-attributes"));
    expect(at("delete job formica-temporal-search-attributes")).toBeLessThan(order.findIndex((line) => line.includes("kustomize") && !line.includes("/database")));
    expect(order.findIndex((line) => line.includes("kustomize") && !line.includes("/database"))).toBeLessThan(at("helm upgrade"));
    expect(at("helm upgrade")).toBeLessThan(at("wait --for=condition=complete job/formica-temporal-search-attributes"));
    expect(readFileSync(calls, "utf8")).toContain("--version");
  }, 30_000);

  it("rewrites only the install scripts of an existing instance to this version, leaving the benchmark and the instance settings alone", () => {
    const out = mkdtempSync(join(tmpdir(), "instance-"));
    initInstance({ root, out, products: ["acme/web"], formicaRepo: "acme/formica", org: "acme", version: "v1.2.3", registry: "ghcr.io/acme/formica" });
    writeFileSync(join(out, "scripts/deploy.sh"), "#!/bin/sh\necho old version\n");
    writeFileSync(join(out, "benchmark/cases.json"), "[]\n");
    const written = refreshScripts({ root, out });
    expect(written).toContain("scripts/deploy.sh");
    expect(written).toContain("scripts/temporal.sh");
    expect(readFileSync(join(out, "scripts/deploy.sh"), "utf8")).toContain("temporal.sh");
    expect(readFileSync(join(out, "benchmark/cases.json"), "utf8")).toBe("[]\n");
    expect(written.some((f) => f.startsWith("benchmark") || f.startsWith("product") || f === "deploy/instance.json")).toBe(false);
  });
});
