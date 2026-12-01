import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { MemoryObjectStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { evaluateLint, evaluatePolicies, formatFindings, parseMarkdown, referencedIssues } from "../src/lint.ts";
import { MARKS } from "../src/extensions/github.ts";
import { defaultReviewGate, finalVerdict, quoteNearLine, validCitation } from "../src/roles/judge.ts";
import { renderSpec } from "../src/roles/spec.ts";
import { validateFixedLayer } from "../src/validate-fixed.ts";

const lintDir = fileURLToPath(new URL("../../../fixed-layer/examples/lint/", import.meta.url));
const examples = fileURLToPath(new URL("../../../fixed-layer/examples/", import.meta.url));

/** 例の lint/ を固定層の置き場に入れる。 */
async function exampleLint(): Promise<MemoryObjectStore> {
  const fixed = new MemoryObjectStore();
  for (const name of readdirSync(lintDir)) await fixed.put(`lint/${name}`, readFileSync(join(lintDir, name), "utf8"));
  return fixed;
}

const fullSpec = {
  intent: "Clerks find a product without scrolling.",
  userStories: ["As a clerk, I search by name."],
  requirements: ["The CLI has a search command.", "Matches print one per line."],
  successCriteria: ["Every match is found."],
  boundaries: { always: ["Keep commands working."], askFirst: ["Changing the data format."], never: ["Add a network dependency."] },
};
const bodyOf = (spec: Parameters<typeof renderSpec>[1], dependsOn: number[] = []) => [MARKS.spec, renderSpec("Search", spec), ...dependsOn.map((n) => `Depends on #${n}`)].join("\n");
const specInput = (body: string, references: { number: number; exists: boolean }[] = []) => ({
  repo: "acme/shop",
  issue: 7,
  text: body,
  blocks: parseMarkdown(body),
  dependsOn: references.map((r) => r.number),
  references,
  budget: { maxBuilderRuns: 8, maxCostUsd: 5 },
});

describe("parseMarkdown", () => {
  it("splits the spec into headings, paragraphs and items with the line they start on", () => {
    const text = ["<!-- formica:spec -->", "# Title", "", "## Intent", "", "Why it", "matters.", "", "- FR-001 one", "  continued", "1. ordered", "", "```", "# not a heading", "```", "### Never"].join("\n");
    expect(parseMarkdown(text)).toEqual([
      { type: "comment", text: "<!-- formica:spec -->", line: 1 },
      { type: "heading", level: 1, text: "Title", line: 2 },
      { type: "heading", level: 2, text: "Intent", line: 4 },
      { type: "paragraph", text: "Why it matters.", line: 6 },
      { type: "item", text: "FR-001 one continued", ordered: false, line: 9 },
      { type: "item", text: "ordered", ordered: true, line: 11 },
      { type: "code", text: "# not a heading", line: 13 },
      { type: "heading", level: 3, text: "Never", line: 16 },
    ]);
  });

  it("keeps the line numbers of the comment the PM posts", () => {
    const body = bodyOf(fullSpec);
    const lines = body.split("\n");
    for (const block of parseMarkdown(body)) {
      if (block.type === "heading") expect(lines[block.line - 1]).toBe(`${"#".repeat(block.level)} ${block.text}`);
      if (block.type === "item") expect(lines[block.line - 1]).toBe(`- ${block.text}`);
    }
    expect(parseMarkdown(body).find((b) => b.type === "item" && b.text.startsWith("FR-002"))?.line).toBe(lines.indexOf("- FR-002 Matches print one per line.") + 1);
  });

  it("finds the issues the text names", () => {
    expect(referencedIssues("Depends on #3\nsee #12 and #3, not a&#39; or x#4")).toEqual([3, 12]);
  });
});

describe("evaluateLint", { timeout: 30_000 }, () => {
  it("evaluates nothing when the fixed layer has no lint/", async () => {
    expect(await evaluateLint(new MemoryObjectStore(), "spec", {})).toBeUndefined();
    expect(await evaluateLint(undefined, "spec", {})).toBeUndefined();
    const onlyPlan = new MemoryObjectStore();
    await onlyPlan.put("lint/plan.rego", "package formica.lint.plan\n");
    expect(await evaluateLint(onlyPlan, "spec", {})).toBeUndefined();
  });

  it("passes a complete spec and denies a missing section and a dependency that does not exist with the example policy", async () => {
    const fixed = await exampleLint();
    expect(await evaluateLint(fixed, "spec", specInput(bodyOf(fullSpec, [3]), [{ number: 3, exists: true }]))).toEqual({ deny: [], warn: [] });
    const { intent: _, ...noIntent } = fullSpec;
    const body = bodyOf(noIntent, [99]);
    const result = await evaluateLint(fixed, "spec", specInput(body, [{ number: 99, exists: false }]));
    const dependsLine = body.split("\n").indexOf("Depends on #99") + 1;
    expect(result?.deny).toEqual([
      { rule: "spec/section", line: 1, msg: "the spec has no ## Intent section" },
      { rule: "spec/depends-on", line: dependsLine, msg: "depends on #99, which does not exist in acme/shop" },
    ]);
    expect(formatFindings(result!.deny)).toBe(`1: [spec/section] the spec has no ## Intent section\n${dependsLine}: [spec/depends-on] depends on #99, which does not exist in acme/shop`);
  });

  it("fails loudly when a policy does not compile, names the wrong package or returns the wrong shape", async () => {
    const broken = new MemoryObjectStore();
    await broken.put("lint/spec.rego", "package formica.lint.spec\n\ndeny contains x if {\n");
    await expect(evaluateLint(broken, "spec", {})).rejects.toThrow(/lint\/spec\.rego could not be evaluated/);
    await expect(evaluatePolicies({ "spec.rego": "package other\n\nimport rego.v1\n\nx := 1\n" }, "spec", {})).rejects.toThrow(/defines no package formica\.lint\.spec/);
    await expect(evaluatePolicies({ "spec.rego": 'package formica.lint.spec\n\nimport rego.v1\n\ndeny contains "plain text" if true\n' }, "spec", {})).rejects.toThrow(/needs a string rule, an integer line and a string msg/);
    await expect(evaluateLint(broken, "spec", {}, { opaPath: "/nonexistent/opa" })).rejects.toThrow(/could not be evaluated/);
  });
});

describe("validateFixedLayer on lint/", { timeout: 60_000 }, () => {
  it("runs opa test and opa check --strict on lint/ and reports what fails", async () => {
    const dir = mkdtempSync(join(tmpdir(), "formica-lint-fixed-"));
    try {
      cpSync(examples, dir, { recursive: true });
      expect((await validateFixedLayer(dir, { formicaRepo: "acme/formica" })).filter((p) => p.startsWith("lint:"))).toEqual([]);
      // 試験が落ちる。
      writeFileSync(join(dir, "lint/plan_test.rego"), "package formica.lint.plan_test\n\nimport data.formica.lint.plan\nimport rego.v1\n\ntest_always_fails if {\n\tcount(plan.deny) == 1 with input as {\"items\": [], \"budget\": {\"maxBuilderRuns\": 8}}\n}\n");
      // 厳しい検査だけが見つける書き損じ。使わない import は opa test では通る。
      writeFileSync(join(dir, "lint/extra.rego"), "package formica.lint.extra\n\nimport rego.v1\nimport data.formica.lint.plan\n\nx := 1\n");
      const problems = (await validateFixedLayer(dir, { formicaRepo: "acme/formica" })).filter((p) => p.startsWith("lint:"));
      expect(problems.some((p) => p.includes("test_always_fails"))).toBe(true);
      expect(problems.some((p) => /unused import|import.*unused/i.test(p))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the judge's citations", () => {
  const file = ["{", '  "name": "ui",', '  "license": "GPL-3.0",', '  "private": true', "}"].join("\n");

  it("hold only when the quote is on the line or the two lines around it", () => {
    expect(quoteNearLine(file, 3, '"license": "GPL-3.0"')).toBe(true);
    expect(quoteNearLine(file, 5, '  "license":   "GPL-3.0"  ')).toBe(true);
    // 行がずれすぎている。
    expect(quoteNearLine(["a", "b", "c", "d", "e", "f", "license GPL"].join("\n"), 1, "license GPL")).toBe(false);
    // 行がファイルの外。
    expect(quoteNearLine(file, 6, "}")).toBe(false);
    // 引用がファイルに無い。
    expect(quoteNearLine(file, 3, '"license": "MIT"')).toBe(false);
    expect(quoteNearLine(file, 3, "   ")).toBe(false);
  });

  it("are checked against the working tree, and the invalid ones are dropped", async () => {
    const files: Record<string, string> = { "ui/package.json": file };
    const env = {
      exists: (path: string) => Promise.resolve({ ok: true as const, value: path in files }),
      readTextFile: (path: string) => Promise.resolve(path in files ? { ok: true as const, value: files[path]! } : { ok: false as const, error: new Error("missing") }),
    } as never;
    const good = { file: "./ui/package.json", line: 3, quote: '"license": "GPL-3.0",', rule: "Constitution 9" };
    expect(await validCitation(env, good, context)).toEqual({ file: "ui/package.json", line: 3, rule: "constitution 9", quote: '"license": "GPL-3.0",' });
    expect(await validCitation(env, { ...good, line: 40 }, context)).toBeUndefined();
    expect(await validCitation(env, { ...good, quote: '"license": "MIT"' }, context)).toBeUndefined();
    expect(await validCitation(env, { ...good, file: "ui/missing.json" }, context)).toBeUndefined();
    expect(await validCitation(env, { ...good, rule: "good taste" }, context)).toBeUndefined();
    expect(await validCitation(env, { ...good, file: "../etc/passwd" }, context)).toBeUndefined();
    expect(await validCitation(undefined, good, context)).toBeUndefined();
  });
});

describe("the tenets gate", { timeout: 30_000 }, () => {
  const cited = { file: "ui/package.json", line: 3, rule: "constitution 9", quote: '"license": "GPL-3.0"' };
  const inputs = [
    { tenets: "upheld" as const, violations: [], dropped: 0 },
    { tenets: "broken" as const, violations: [cited], dropped: 0 },
    { tenets: "upheld" as const, violations: [cited], dropped: 1 },
    { tenets: "broken" as const, violations: [], dropped: 2 },
  ];

  it("denies a validated violation and warns on an uncited broken with review.rego", async () => {
    const fixed = await exampleLint();
    expect(await evaluateLint(fixed, "review", inputs[1])).toEqual({ deny: [{ rule: "review/tenet-violation", line: 3, msg: "ui/package.json:3 breaks constitution 9" }], warn: [] });
    expect(await evaluateLint(fixed, "review", inputs[3])).toEqual({ deny: [], warn: [{ rule: "review/uncited", line: 0, msg: "the judge flagged a possible tenet concern without a citation" }] });
  });

  it("has a built-in default that decides as the example review.rego does", async () => {
    const fixed = await exampleLint();
    for (const input of inputs) expect(defaultReviewGate(input)).toEqual(await evaluateLint(fixed, "review", input));
  });

  it("writes the verdict text from the gate without the judge's words or quotes", () => {
    const good = { total: 2, satisfaction: 1, checksPassed: true, checksFailed: [], tenets: "upheld", tenetsReasons: [] };
    expect(finalVerdict(good, 0.9).summary).toContain("Tenets and constitution: upheld.");
    const broken = finalVerdict({ ...good, tenets: "broken", tenetsReasons: ["GPL is not allowed"], tenetsViolations: [{ file: "ui/package.json", line: 3, rule: "constitution 9" }], tenetsGate: defaultReviewGate(inputs[1]!) }, 0.9);
    expect(broken).toMatchObject({ passed: false, critique: "- ui/package.json:3 breaks constitution 9" });
    expect(broken.summary).toContain("Tenets and constitution: broken.");
    expect(broken.critique).not.toContain("GPL");
    const flagged = finalVerdict({ ...good, satisfaction: 0.2, critique: "The build did not satisfy the acceptance scenarios.", tenets: "broken", tenetsReasons: ["it feels wrong"], tenetsViolations: [], tenetsGate: defaultReviewGate(inputs[3]!) }, 0.9);
    expect(flagged.summary).toContain("Tenets and constitution: flagged (uncited).");
    expect(flagged.critique).toBe("The build did not satisfy the acceptance scenarios.\n- the judge flagged a possible tenet concern without a citation (this does not block approval)");
    expect(finalVerdict({ ...good, tenets: "broken", tenetsGate: defaultReviewGate(inputs[3]!) }, 0.9).passed).toBe(true);
    // fixed layer の決まりが deny を返せば、judge が upheld と書いても止める。
    const denied = finalVerdict({ ...good, tenetsGate: { deny: [{ rule: "review/x", line: 1, msg: "a.ts:1 breaks product tenets" }], warn: [] } }, 0.9);
    expect([denied.passed, denied.summary.includes("Tenets and constitution: broken."), denied.critique]).toEqual([false, true, "- a.ts:1 breaks product tenets"]);
  });
});
