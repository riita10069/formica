import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { initInstance, moduleOutputs } from "../src/instance-init.ts";
import { validateFixedLayer } from "../src/validate-fixed.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const main = fileURLToPath(new URL("../src/main.ts", import.meta.url));

describe("starting formica on another project", () => {
  it("writes an instance repository from this version's files, without cloning or forking formica", () => {
    const out = mkdtempSync(join(tmpdir(), "instance-"));
    const written = initInstance({ root, out, products: ["acme/web", "acme/api"], formicaRepo: "acme/formica", version: "v1.2.3", registry: "ghcr.io/acme/formica" });
    for (const file of [".formica/rules.cue", ".formica/policy/trust.cedar", ".formica/prompts/judge.md", ".formica/rigs/acme__web.json", ".formica/rigs/acme__api.json", "infra/main.tf", "infra/outputs.tf", "infra/bootstrap/main.tf", "infra/fixed-layer/main.tf", "deploy/instance.json", ".formica-version", ".github/workflows/fixed-layer.yml", ".github/CODEOWNERS", "sandbox/Dockerfile", "scripts/cluster.sh", "scripts/deploy.sh", "scripts/mirror-images.sh"]) {
      expect(written, file).toContain(file);
    }
    // 例の製品は写さず、製品の tenets は人間が書くまで置かない。
    expect(existsSync(join(out, ".formica/rigs/acme__shop.json"))).toBe(false);
    expect(existsSync(join(out, ".formica/tenets/acme__web.md"))).toBe(false);
    expect(readFileSync(join(out, ".formica/rules.cue"), "utf8")).toContain('repos: ["acme/web", "acme/api", "acme/formica"]');
    // Terraform は版の ref で formica の module を読み、render が読む output をすべて root に出す。
    const infra = readFileSync(join(out, "infra/main.tf"), "utf8");
    expect(infra).toContain('source = "git::https://github.com/acme/formica.git//terraform?ref=v1.2.3"');
    const outputs = readFileSync(join(out, "infra/outputs.tf"), "utf8");
    for (const name of moduleOutputs(root)) expect(outputs, name).toContain(`value = module.formica.${name}`);
    expect(JSON.parse(readFileSync(join(out, "deploy/instance.json"), "utf8"))).toMatchObject({ formicaRepo: "acme/formica", tags: { harness: "v1.2.3", sandbox: "v1.2.3" } });
    // CI は formica を checkout せず、その版のイメージで確かめる。
    const ci = readFileSync(join(out, ".github/workflows/fixed-layer.yml"), "utf8");
    expect(ci).not.toMatch(/repository: \$\{\{ vars\.FORMICA_REPO/);
    expect(ci).toContain("validate-fixed-layer /work --formica-repo \"acme/formica\"");
    expect(readFileSync(join(out, "scripts/cluster.sh"), "utf8")).toContain('cd "$(dirname "$0")/.."');
    // もうある instance のリポジトリには書かない。
    expect(() => initInstance({ root, out, products: ["acme/web"], formicaRepo: "acme/formica", version: "v1.2.3" })).toThrow(/already has a .formica/);
  });

  it("validates the new fixed layer with this version's schema, and asks for the product tenets a human has to write", async () => {
    const out = mkdtempSync(join(tmpdir(), "instance-"));
    initInstance({ root, out, products: ["acme/web"], formicaRepo: "acme/formica", version: "v1.2.3" });
    const before = await validateFixedLayer(join(out, ".formica"), { formicaRepo: "acme/formica", root });
    expect(before).toEqual(["tenets/acme__web.md is missing; every product formica builds needs its tenets"]);
    writeFileSync(join(out, ".formica/tenets/acme__web.md"), "Keep the checkout working on a phone.\n");
    expect(await validateFixedLayer(join(out, ".formica"), { formicaRepo: "acme/formica", root })).toEqual([]);
    expect(existsSync(join(out, ".formica/rules.json"))).toBe(true);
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
});
