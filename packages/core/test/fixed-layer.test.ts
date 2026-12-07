import { execFile } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { describe, expect, it } from "vitest";
import { codeownersPattern, globPattern, modelLimitsFor, needsHumanReview, parseFixedLayerRules, parseRigManifest } from "../src/index.ts";
import { exampleRules } from "./rules.ts";

const run = promisify(execFile);
const root = fileURLToPath(new URL("../../../fixed-layer/", import.meta.url));

describe("fixed layer schema", () => {
  it("validates the example rules and exports exactly the committed JSON that harness reads", async () => {
    const { stdout } = await run("cue", ["export", "-e", "rules", `${root}schema/rules.cue`, `${root}examples/rules.cue`]);
    const committed = readFileSync(`${root}examples/rules.json`, "utf8");
    expect(JSON.parse(stdout)).toEqual(JSON.parse(committed));
    const rules = parseFixedLayerRules(committed);
    expect(rules.stop).toEqual({ all: false, inner: false, outer: false, meta: false, secretary: false });
  });

  it("refuses a secretary limit that is not a whole number from 1 to 200, so the cap cannot silently stop working", () => {
    const committed = JSON.parse(readFileSync(`${root}examples/rules.json`, "utf8")) as { secretary: Record<string, unknown> };
    const withSecretary = (extra: Record<string, unknown>) => JSON.stringify({ ...committed, secretary: { ...committed.secretary, ...extra } });
    expect(parseFixedLayerRules(withSecretary({})).secretary?.maxRequestsPerDay).toBe(10);
    for (const bad of ["10", 0, 1.5, 201]) expect(() => parseFixedLayerRules(withSecretary({ maxRequestsPerDay: bad }))).toThrow(/maxRequestsPerDay/);
    expect(() => parseFixedLayerRules(withSecretary({ maxSchedules: "many" }))).toThrow(/maxSchedules/);
  });

  it("rejects people without an identity, thresholds over 1 and unknown candidate kinds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "cue-"));
    const base = readFileSync(`${root}examples/rules.cue`, "utf8");
    const cases = [
      base.replace('{name: "alice", github: "alice", slack: "U0ALICE"}', '{name: "alice"}'),
      base.replace("threshold: 0.9", "threshold: 1.5"),
      base.replace('system: ["fix", "investigation"]', 'system: ["merge-everything"]'),
    ];
    for (const [i, text] of cases.entries()) {
      const file = join(dir, `bad${i}.cue`);
      writeFileSync(file, text);
      await expect(run("cue", ["vet", "-c", `${root}schema/rules.cue`, file])).rejects.toThrow();
    }
  });

  it("validates every example rig against the rig schema", async () => {
    for (const name of readdirSync(`${root}examples/rigs`)) {
      await run("cue", ["vet", "-c", "-d", "#Rig", `${root}schema/rig.cue`, `${root}examples/rigs/${name}`]);
      expect(parseRigManifest(JSON.parse(readFileSync(`${root}examples/rigs/${name}`, "utf8"))).checks.length).toBeGreaterThan(0);
    }
    const dir = mkdtempSync(join(tmpdir(), "rig-"));
    // judge の probe が外のサービスを叩けないよう、http の probe は sandbox の中の localhost だけを指す。
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ name: "x", pool: "node", setup: [], checks: [{ name: "t", command: "true" }], probes: [{ name: "p", kind: "http", baseUrl: "https://example.com" }] }));
    await expect(run("cue", ["vet", "-c", "-d", "#Rig", `${root}schema/rig.cue`, join(dir, "bad.json")])).rejects.toThrow();
    // 動作確認の手順は、rig にある probe だけを名指せる。
    expect(() => parseRigManifest({ name: "x", pool: "node", setup: [], checks: [{ name: "t", command: "true" }], probes: [], playbook: [{ name: "s", probe: "missing", expect: {} }] })).toThrow(/unknown probe/);
  });
});

describe("human review paths", () => {
  it("match globs the way CODEOWNERS reads them, only in their repository", () => {
    expect(globPattern(".github/**").test(".github/workflows/ci.yml")).toBe(true);
    expect(globPattern("src/*.ts").test("src/a.ts")).toBe(true);
    expect(globPattern("src/*.ts").test("src/x/a.ts")).toBe(false);
    expect(globPattern("**/migrations/*.sql").test("db/migrations/1.sql")).toBe(true);
    expect(globPattern("**/migrations/*.sql").test("migrations/1.sql")).toBe(true);
    expect(globPattern("products.json").test("products_json")).toBe(false);
    const rules = { ...exampleRules, humanReview: [{ repo: "acme/shop", paths: ["products.json"] }] };
    expect(needsHumanReview(rules, "acme/shop", ["cli.js", "products.json"])).toEqual(["products.json"]);
    expect(needsHumanReview(rules, "acme/other", ["products.json"])).toEqual([]);
    expect(needsHumanReview(exampleRules, "acme/shop", ["products.json"])).toEqual([]);
  });

  it("reads humanReview paths the way CODEOWNERS does, so the same lines in both ask a human for the same files", () => {
    const cases: [string, string, boolean][] = [
      ["/src/auth/**", "src/auth/a.ts", true],
      ["/src/auth/", "src/auth/x/y.ts", true],
      ["src/auth/", "src/authx.ts", false],
      ["products.json", "sub/products.json", true],
      ["/products.json", "sub/products.json", false],
      [".github/**", ".github/workflows/check.yml", true],
      [".github/**", "web/.github/a", false],
      ["docs", "docs/a.md", true],
      ["*.md", "a/b.md", true],
      ["/docs/*.md", "docs/x/a.md", false],
      ["docs/*", "docs/a.md", true],
      ["docs/*", "docs/a/b.md", false],
      ["docs/**", "docs/a/b.md", true],
    ];
    for (const [path, file, matches] of cases) expect(codeownersPattern(path).test(file), `${path} ${file}`).toBe(matches);
    const rules = { ...exampleRules, humanReview: [{ repo: "acme/shop", paths: ["/src/auth/"] }] };
    expect(needsHumanReview(rules, "acme/shop", ["src/auth/token.ts", "src/cart.ts"])).toEqual(["src/auth/token.ts"]);
  });
});

describe("modelLimitsFor", () => {
  it("splits each model's TPM and concurrency between production and evaluation, so the two together stay within the fixed layer's quota", () => {
    const scaling = { models: { m: { tpm: 1_000_000, concurrency: 10 } }, sandboxes: 1, connectionShare: 1, tpmPerSession: 1, headroom: 1, evaluationShare: 0.3 };
    const production = modelLimitsFor(scaling, "production").m!;
    const evaluation = modelLimitsFor(scaling, "evaluation").m!;
    expect(production).toEqual({ tpm: 700_000, concurrency: 7 });
    expect(evaluation).toEqual({ tpm: 300_000, concurrency: 3 });
    expect(production.tpm + evaluation.tpm).toBeLessThanOrEqual(1_000_000);
    // 省けば 0.25 を評価に分ける。
    const { evaluationShare: _omit, ...plain } = scaling;
    expect(modelLimitsFor(plain, "evaluation").m!.tpm).toBe(250_000);
    // 割り切れなくても、本番は評価の分を引いた残りなので、足して上限を越えない。
    const odd = { ...scaling, models: { m: { tpm: 1_001, concurrency: 7 } }, evaluationShare: 0.25 };
    const sum = (k: "tpm" | "concurrency") => modelLimitsFor(odd, "production").m![k] + modelLimitsFor(odd, "evaluation").m![k];
    expect([sum("tpm"), sum("concurrency")]).toEqual([1_001, 7]);
  });

  it("splits each side again between the builder and the other roles, so the builder's rows cannot use up the others' share", () => {
    const scaling = { models: { m: { tpm: 1_000_000, concurrency: 20 } }, sandboxes: 1, connectionShare: 1, tpmPerSession: 1, headroom: 1, evaluationShare: 0.25, builderShare: 0.4 };
    const builder = modelLimitsFor(scaling, "production", "builder").m!;
    const others = modelLimitsFor(scaling, "production", "judge").m!;
    expect(builder).toEqual({ tpm: 300_000, concurrency: 6 });
    expect(others).toEqual({ tpm: 450_000, concurrency: 9 });
    expect(builder.tpm + others.tpm + modelLimitsFor(scaling, "evaluation").m!.tpm).toBe(1_000_000);
  });

  it("refuses a split that would leave production or evaluation without a concurrent call", () => {
    const base = JSON.parse(readFileSync(fileURLToPath(new URL("../../../fixed-layer/examples/rules.json", import.meta.url)), "utf8")) as Record<string, unknown> & { scaling: Record<string, unknown> };
    const withScaling = (models: Record<string, { tpm: number; concurrency: number }>, evaluationShare?: number) =>
      JSON.stringify({ ...base, scaling: { ...base.scaling, models, ...(evaluationShare === undefined ? {} : { evaluationShare }) } });
    expect(() => parseFixedLayerRules(withScaling({ small: { tpm: 100_000, concurrency: 2 } }))).toThrow(/cannot be split by evaluationShare/);
    expect(() => parseFixedLayerRules(withScaling({ m: { tpm: 100_000, concurrency: 8 } }, 0))).toThrow(/must be in \(0, 1\)/);
    expect(() => parseFixedLayerRules(withScaling({ m: { tpm: 100_000, concurrency: 8 } }))).not.toThrow();
    // sandbox の数を分けた両側が、既定の Pod 一つ分の 8 を持たなければ断る。
    expect(() => parseFixedLayerRules(JSON.stringify({ ...base, scaling: { ...base.scaling, sandboxes: 12 } }))).toThrow(/each side needs at least 8/);
  });
});
