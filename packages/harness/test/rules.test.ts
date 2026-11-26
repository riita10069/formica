import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { MemoryObjectStore } from "@formica/core";
import { describe, expect, it } from "vitest";
import { checkFixedLayer } from "../src/fixed-check.ts";
import { writingRulesOf } from "../src/roles/common.ts";
import { createRulesExtension, loadRules, matchingRules, parseRule, writtenBy, type Rule } from "../src/extensions/rules.ts";

const examples = fileURLToPath(new URL("../../../fixed-layer/examples/rules/", import.meta.url));
const exampleRules = () => readdirSync(examples).map((file) => parseRule(file, readFileSync(join(examples, file), "utf8")));

type Hooks = {
  beforeTool: (call: unknown, api: unknown, context: unknown) => { block?: string } | undefined;
  afterTool: (call: unknown, result: unknown, api: unknown, context: unknown) => { output: { text: string }[] } | undefined;
};
const hooksOf = (rules: readonly Rule[]) => (createRulesExtension(() => rules).hooks![0] as unknown as { handlers: Hooks }).handlers;

describe("固定層の書き込みの決まり", () => {
  it("例の決まりはどれも読め、試験を飛ばす書き込みは止め、仮置きの実装には注意を足す", () => {
    const rules = exampleRules();
    expect(rules.map((r) => r.name).sort()).toEqual(["no-placeholders", "no-skipped-tests"]);
    expect(matchingRules(rules, "test/cart.test.js", 'it.skip("adds", () => {})').map((r) => [r.name, r.interrupt])).toEqual([["no-skipped-tests", true]]);
    expect(matchingRules(rules, "src/cart.ts", 'throw new Error("TODO")').map((r) => [r.name, r.interrupt])).toEqual([["no-placeholders", false]]);
    expect(matchingRules(rules, "src/cart.ts", "export const total = 1;")).toEqual([]);
  });

  it("scope の glob に合うパスにだけ当てる", () => {
    const rule = parseRule("go.md", "---\ncondition: 'panic\\('\nscope: '**/*.go'\ninterrupt: true\n---\nReturn errors instead of panicking.\n");
    expect(matchingRules([rule], "internal/server.go", "panic(err)")).toHaveLength(1);
    expect(matchingRules([rule], "./cmd/main.go", "panic(err)")).toHaveLength(1);
    expect(matchingRules([rule], "web/app.ts", "panic(err)")).toEqual([]);
  });

  it("edit は書き換える行の中身を、write はファイルの中身を見て、ほかの道具は見ない", () => {
    expect(writtenBy("edit", { path: "a.ts", edits: [{ anchor: "1:ab", content: "x" }, { anchor: "3:cd", content: "y" }] })).toEqual({ path: "a.ts", text: "x\ny" });
    expect(writtenBy("write", { path: "a.ts", content: "z" })).toEqual({ path: "a.ts", text: "z" });
    expect(writtenBy("read", { path: "a.ts" })).toBeUndefined();
  });

  it("interrupt の決まりは書く前に毎回止め、そうでない決まりは once なら一つの会話で一度だけ結果に足す", () => {
    const hooks = hooksOf(exampleRules());
    const skip = { name: "write", arguments: { path: "test/a.test.js", content: 'it.skip("x", () => {})' } };
    expect(hooks.beforeTool(skip, {}, context)?.block).toContain("[formica rule no-skipped-tests]");
    expect(hooks.beforeTool(skip, {}, context)?.block).toContain("Not written");
    const placeholder = { name: "write", arguments: { path: "src/a.ts", content: "// TODO: implement" } };
    expect(hooks.beforeTool(placeholder, {}, context)).toBeUndefined();
    const result = { output: [{ type: "text", text: "Wrote src/a.ts" }] };
    expect(hooks.afterTool(placeholder, result, {}, context)?.output.at(-1)?.text).toContain("[formica rule no-placeholders]");
    expect(hooks.afterTool(placeholder, result, {}, context)).toBeUndefined();
    // 失敗した書き込みには足さない。
    expect(hooksOf(exampleRules()).afterTool(placeholder, { ...result, isError: true }, {}, context)).toBeUndefined();
  });

  it("形の崩れた決まりは、どこが悪いかを示して読まない", () => {
    expect(() => parseRule("a.md", "no front matter")).toThrow(/front matter/);
    expect(() => parseRule("a.md", "---\nname: a\n---\nbody")).toThrow(/condition/);
    expect(() => parseRule("a.md", "---\ncondition: '('\n---\nbody")).toThrow(/regular expression/);
    expect(() => parseRule("a.md", `---\ncondition: '${"a".repeat(201)}'\n---\nbody`)).toThrow(/longer than/);
    expect(() => parseRule("a.md", "---\ncondition: 'x'\ninterrupt: maybe\n---\nbody")).toThrow(/interrupt/);
    expect(() => parseRule("a.md", "---\ncondition: 'x'\n---\n")).toThrow(/says nothing/);
  });

  it("固定層の rules/ から読み、壊れた決まりは固定層を確かめるときに示す", async () => {
    const fixed = new MemoryObjectStore();
    await fixed.put("rules/no-skipped-tests.md", readFileSync(join(examples, "no-skipped-tests.md"), "utf8"));
    await fixed.put("rules/README.txt", "not a rule");
    expect((await loadRules(fixed)).map((r) => r.name)).toEqual(["no-skipped-tests"]);
    await fixed.put("rules/broken.md", "---\nname: broken\n---\nbody");
    await expect(loadRules(fixed)).rejects.toThrow(/broken needs a condition/);
    expect((await checkFixedLayer(fixed)).some((p) => p.startsWith("rules/: rule broken needs a condition"))).toBe(true);
  });
});

describe("書き込みの決まりを読み直すとき", () => {
  it("壊れた決まりが置かれたあとに開いた session も、この process が前に読めた決まりで続け、一度も読めていなければ開かない", async () => {
    const fixed = new MemoryObjectStore();
    await fixed.put("rules/broken.md", "---\nname: broken\n---\nbody");
    await expect(writingRulesOf({ fixed }, "builder")).rejects.toThrow(/needs a condition/);
    await fixed.remove("rules/broken.md");
    await fixed.put("rules/no-skipped-tests.md", readFileSync(join(examples, "no-skipped-tests.md"), "utf8"));
    expect((await writingRulesOf({ fixed }, "builder")).map((r) => r.name)).toEqual(["no-skipped-tests"]);
    await fixed.put("rules/broken.md", "---\nname: broken\n---\nbody");
    const logged: string[] = [];
    expect((await writingRulesOf({ fixed, log: (m) => void logged.push(m) }, "builder")).map((r) => r.name)).toEqual(["no-skipped-tests"]);
    expect(logged).toEqual(["could not read the fixed layer's rules"]);
  });
});
