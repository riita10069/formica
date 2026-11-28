import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DirectoryObjectStore } from "@formica/adapters";
import { describe, expect, it } from "vitest";
import { checkFixedLayer } from "../src/fixed-check.ts";

const examples = fileURLToPath(new URL("../../../fixed-layer/examples/", import.meta.url));

describe("checkFixedLayer", () => {
  it("accepts the example fixed layer, the shape of .formica in an instance repository", async () => {
    expect(await checkFixedLayer(new DirectoryObjectStore(examples), { formicaRepo: "acme/formica" })).toEqual([]);
  });

  it("finds what the harness would refuse to open with", async () => {
    const dir = mkdtempSync(join(tmpdir(), "formica-fixed-"));
    try {
      cpSync(examples, dir, { recursive: true });
      rmSync(join(dir, "prompts/judge.md"));
      rmSync(join(dir, "rigs/acme__shop.json"));
      rmSync(join(dir, "tenets/acme__shop.md"));
      writeFileSync(join(dir, "policy/trust.cedar"), 'permit (principal == Formica::Nobody::"x", action, resource);');
      const rules = JSON.parse(readFileSync(join(dir, "rules.json"), "utf8")) as { humanReview: { repo: string }[] };
      rules.humanReview[0]!.repo = "someone/else";
      writeFileSync(join(dir, "rules.json"), JSON.stringify(rules));
      const cases = JSON.parse(readFileSync(join(dir, "benchmark/cases.json"), "utf8")) as { scenarios: string }[];
      writeFileSync(join(dir, "benchmark/cases.json"), JSON.stringify(cases.map((c) => ({ ...c, scenarios: `${c.scenarios}/v2` }))));
      // formica の rig の playbook の file は、file があっても Meta の sandbox には置かれない。
      const formica = JSON.parse(readFileSync(join(dir, "rigs/formica.json"), "utf8")) as Record<string, unknown>;
      writeFileSync(join(dir, "rigs/formica.json"), JSON.stringify({ ...formica, files: ["e2e/run.sh"] }));
      mkdirSync(join(dir, "playbooks/acme__formica/e2e"), { recursive: true });
      writeFileSync(join(dir, "playbooks/acme__formica/e2e/run.sh"), "make check\n");
      const problems = await checkFixedLayer(new DirectoryObjectStore(dir), { formicaRepo: "acme/formica" });
      expect(problems.some((p) => p.startsWith("prompts/judge.md is missing"))).toBe(true);
      expect(problems.some((p) => p.startsWith("rigs/acme__shop.json is missing"))).toBe(true);
      expect(problems.some((p) => p.startsWith("tenets/acme__shop.md is missing"))).toBe(true);
      expect(problems.some((p) => p.startsWith("policy/trust.cedar:"))).toBe(true);
      expect(problems.some((p) => p.startsWith("rules.json: humanReview names someone/else"))).toBe(true);
      // 採点が投げる形の scenario の置き場は、CI で止める。
      expect(problems.some((p) => p.includes("must be one directory under benchmark/scenarios/"))).toBe(true);
      expect(problems.some((p) => p.startsWith("rigs/formica.json names playbook files"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("checkFixedLayer without benchmark cases", () => {
  it("asks for benchmark/cases.json when the allowlist has a product", async () => {
    const dir = mkdtempSync(join(tmpdir(), "formica-fixed-"));
    try {
      cpSync(examples, dir, { recursive: true });
      rmSync(join(dir, "benchmark/cases.json"));
      const problems = await checkFixedLayer(new DirectoryObjectStore(dir), { formicaRepo: "acme/formica" });
      expect(problems.some((p) => p.startsWith("benchmark/cases.json is missing"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the instance repository template", () => {
  it("lists every part of the example fixed layer under .formica", () => {
    const readme = readFileSync(fileURLToPath(new URL("../../../fixed-layer/templates/instance/README.md", import.meta.url)), "utf8");
    // rules.json は CI が rules.cue から書き出すので、雛形には rules.cue を書く。
    const parts = readdirSync(examples).filter((name) => name !== "rules.json" && !name.startsWith("."));
    for (const part of parts) expect(readme, part).toMatch(new RegExp(`^  ${part.replace(".", "\\.")}(/|\\s)`, "m"));
  });
});
