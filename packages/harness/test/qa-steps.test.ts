import { compile } from "@earendil-works/pi-schema";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { describeProbe, execCommand, parseRigManifest, probeArity } from "@formica/core";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryObjectStore } from "@formica/core";
import { scoringRequest } from "../src/loops/scorer.ts";
import { announceMissingProbes, appendStepsTool, missingProbeComment, missingProbeCount, missingProbeOnce, missingProbeTool, probeList, stepsProblem } from "../src/roles/qa.ts";

const rig = parseRigManifest({
  name: "shop",
  pool: "node",
  setup: [],
  checks: [],
  probes: [
    { name: "search", kind: "exec", command: "node cli.js search {0}" },
    { name: "cli", kind: "exec", command: "node cli.js {0}" },
    { name: "list", kind: "exec", command: "node cli.js list" },
    { name: "api", kind: "http", baseUrl: "http://127.0.0.1:3000" },
    { name: "page", kind: "browser", baseUrl: "http://127.0.0.1:3000" },
  ],
});

describe("QA の step definition と rig の probe", () => {
  it("exec の probe は command の {0}、{1} の数だけ引数を受ける", () => {
    expect(probeArity(rig.probes[0]!)).toEqual({ min: 1, max: 1 });
    expect(probeArity(rig.probes[2]!)).toEqual({ min: 0, max: 0 });
    expect(probeArity(rig.probes[3]!)).toEqual({ min: 0, max: 3 });
  });

  it("QA に見せる説明は、probe が何を走らせるかと引数の数を含む", () => {
    expect(describeProbe(rig.probes[0]!)).toContain("node cli.js search {0}");
    expect(describeProbe(rig.probes[0]!)).toContain("needs 1 argument");
    expect(describeProbe(rig.probes[4]!)).toContain("browser");
    // rig の書き手の説明が付けば、それも見せる。
    const described = { name: "cli", kind: "exec", command: "node cli.js {*}", description: "Runs the CLI with an OAuth access token." } as const;
    expect(describeProbe(described)).toMatch(/node cli\.js \{\*\}.*\. Runs the CLI with an OAuth access token\.$/);
    // 作業の QA と採点する QA は同じ一覧を読む。
    expect(probeList(rig).split("\n").slice(1)).toEqual(rig.probes.map((p) => `- ${describeProbe(p)}`));
  });

  it("rig に無い probe を指す step は、report_missing_probe を勧めて断る", () => {
    expect(stepsProblem(rig, [{ pattern: "^I count the products$", probe: "count" }])).toContain("report_missing_probe");
  });

  it("引数が足りない step は断り、args の書き方を示す。捕獲の数も引数の数として数える", () => {
    expect(stepsProblem(rig, [{ pattern: "^I count the products$", probe: "search" }])).toContain('args such as ["$1"]');
    expect(stepsProblem(rig, [{ pattern: "^I search$", probe: "search", args: [] }])).toContain("passes 0");
  });

  it("args の $N が正規表現に無い捕獲を指していれば断る", () => {
    expect(stepsProblem(rig, [{ pattern: "^I search for (\\w+)$", probe: "search", args: ["$2"] }])).toContain("captures 1");
    expect(stepsProblem(rig, [{ pattern: "^I search$", probe: "search", args: ["$1"] }])).toContain("captures 0");
    expect(stepsProblem(rig, [{ pattern: "^I search for (\\w+)$", probe: "search", args: ["$1"] }])).toBeUndefined();
  });

  it("余る捕獲は断らない。judge は捕獲を expect の $1 にも使う", () => {
    expect(stepsProblem(rig, [{ pattern: "^the list shows (\\w+)$", probe: "list" }])).toBeUndefined();
    expect(stepsProblem(rig, [{ pattern: "^searching for (.*) shows (.*)$", probe: "search" }])).toBeUndefined();
    expect(stepsProblem(rig, [{ pattern: "^the page (\\S+) shows (.*)$", probe: "page" }])).toBeUndefined();
  });

  it("probe に合う step は通す", () => {
    expect(
      stepsProblem(rig, [
        { pattern: "^I count the products$", probe: "cli", args: ["count"] },
        { pattern: "^I search for (\\w+)$", probe: "search" },
        { pattern: "^I open (\\S+)$", probe: "page" },
        { pattern: "^I list the products$", probe: "list" },
      ]),
    ).toBeUndefined();
  });
});

describe("probe の足りない振る舞いの知らせ", () => {
  const api = (value: Record<string, unknown>, scenarioPrefix: string) => ({
    conversationId: "c1",
    snapshot: () => Promise.resolve({ data: { scenarioPrefix } }),
    commit: async (fn: (tx: unknown) => Promise<void>) => fn({ doc: () => Promise.resolve({ value }) }),
  });

  it("report_missing_probe は振る舞いを holdout に置き、作業の結果には数だけを足す。同じ振る舞いは二度数えない", async () => {
    const holdout = new MemoryObjectStore();
    const value: Record<string, unknown> = {};
    const tool = missingProbeTool(holdout, false);
    const run = (behavior: string) => tool.execute({ behavior }, api(value, "holdout/tasks/acme/shop/9/") as never, BACKGROUND_CONTEXT);
    const first = await run('sorted prints "Apple" before "apple" on a fixture');
    await run('sorted prints "Apple" before "apple" on a fixture');
    await run("opening the product page");
    expect(JSON.stringify(first)).toContain("Do not write steps");
    expect(missingProbeCount(value)).toBe(2);
    const keys = await holdout.list("holdout/tasks/acme/shop/9/missing-probes/");
    expect(keys).toHaveLength(2);
    expect(JSON.stringify(value)).not.toContain("Apple");
  });

  it("書いてよい置き場の外を名指す依頼では、holdout に書かない", async () => {
    const holdout = new MemoryObjectStore();
    const value: Record<string, unknown> = {};
    const result = await missingProbeTool(holdout, false).execute({ behavior: "x" }, api(value, "holdout/scoring/acme/") as never, BACKGROUND_CONTEXT);
    expect(result.isError).toBe(true);
    expect(await holdout.list("")).toEqual([]);
  });

  it("結果の数は正の整数だけを読む", () => {
    expect(missingProbeCount(undefined)).toBe(0);
    expect(missingProbeCount({ missingProbes: ["a"] })).toBe(0);
    expect(missingProbeCount({ missingProbes: 3 })).toBe(3);
  });

  it("Issue のコメントは振る舞いの文を書かず、数と holdout の置き場と、probe を足す固定層の rig だけを書く", () => {
    const comment = missingProbeComment("acme/shop", 2, "holdout/tasks/acme/shop/9/");
    expect(comment).toContain("2 behavior(s)");
    expect(comment).toContain("holdout/tasks/acme/shop/9/missing-probes/");
    expect(comment).toContain("rigs/acme__shop.json in the fixed layer");
  });

  it("知らせは Issue ごとに一度で、巡回のたびに QA が書き直しても増えない", () => {
    expect(missingProbeOnce("acme/shop", 9)).toBe(missingProbeOnce("acme/shop", 9));
    expect(missingProbeOnce("acme/shop", 9)).not.toBe(missingProbeOnce("acme/shop", 10));
  });
});

describe("QA の道具と知らせの通り道", () => {
  const request = (data: Record<string, unknown>) => ({
    conversationId: "c1",
    snapshot: () => Promise.resolve({ data }),
    commit: () => Promise.resolve(),
  });

  it("append_steps は依頼の rig に合わない step を holdout に書かずに断り、合う step だけを書く", async () => {
    const holdout = new MemoryObjectStore();
    const tool = appendStepsTool(holdout, false);
    const data = { scenarioPrefix: "holdout/tasks/acme/shop/9/", rig: rig as unknown };
    const refused = await tool.execute({ name: "count", steps: [{ pattern: "^I count$", probe: "search" }] }, request(data) as never, BACKGROUND_CONTEXT);
    expect(refused.isError).toBe(true);
    const unknown = await tool.execute({ name: "count", steps: [{ pattern: "^I count$", probe: "count" }] }, request(data) as never, BACKGROUND_CONTEXT);
    expect(JSON.stringify(unknown)).toContain("report_missing_probe");
    expect(await holdout.list("")).toEqual([]);
    const added = await tool.execute({ name: "count", steps: [{ pattern: "^I count$", probe: "cli", args: ["count"] }] }, request(data) as never, BACKGROUND_CONTEXT);
    expect(added.isError).toBeUndefined();
    expect(await holdout.list("")).toEqual(["holdout/tasks/acme/shop/9/count.steps.json"]);
  });

  it("append_steps は数でない status と exit code を受けない", () => {
    const validator = compile(appendStepsTool(new MemoryObjectStore(), false).parameters);
    const step = (expect: Record<string, unknown>) => ({ name: "count", steps: [{ pattern: "^I count$", probe: "cli", expect }] });
    expect(validator.check(step({ status: 200, exitCode: 0 }))).toBe(true);
    // holdout は書き直せないので、どの製品でも外れる期待値を書かせると、その step は二度と直せない。
    expect(validator.check(step({ status: "200 OK" }))).toBe(false);
    expect(validator.check(step({ exitCode: "zero" }))).toBe(false);
    expect(validator.check(step({ status: 2000 }))).toBe(false);
  });

  it("作業の QA は Issue に数と置き場だけを一度だけ書き、振る舞いの文は書かない", async () => {
    const comments: { login: string; body: string }[] = [];
    const github = {
      issueComments: () => Promise.resolve(comments.map((c, i) => ({ id: i, edited: false, ...c }))),
      createIssueComment: (_repo: string, _number: number, body: string) => (comments.push({ login: "formica-qa[bot]", body }), Promise.resolve({ id: comments.length })),
    };
    const identity = { github: github as never, login: "formica-qa[bot]" };
    await announceMissingProbes(identity, "acme/shop", 9, "holdout/tasks/acme/shop/9/", 2);
    await announceMissingProbes(identity, "acme/shop", 9, "holdout/tasks/acme/shop/9/", 3);
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("2 behavior(s)");
    expect(comments[0]!.body).toContain("holdout/tasks/acme/shop/9/missing-probes/");
  });

  it("採点する QA への依頼にも、作業の QA と同じ probe の一覧が付く", () => {
    expect(scoringRequest(rig, "the vision", "the spec")).toContain(probeList(rig));
  });
});

describe("{*} で引数をまとめて渡す exec の probe", () => {
  const quote = (value: string) => `'${value.replace(/'/g, `'\\''`)}'`;
  it("{0} のあとに残った引数を一つずつ引用して並べ、CLI の command と引数を別々の argv にする", () => {
    expect(execCommand("node cli.js {*}", ["add", "milk tea"], quote)).toBe("node cli.js 'add' 'milk tea'");
    expect(execCommand("node cli.js --repo {0} {*}", ["acme", "list"], quote)).toBe("node cli.js --repo 'acme' 'list'");
    expect(execCommand("node cli.js {*}", [], quote)).toBe("node cli.js ");
    // 引数の中の {*} は文字のまま引用し、ほかの引数を引用の外に出さない。
    expect(execCommand("todo {0} {*}", ["{*}", "x; touch /tmp/p"], quote)).toBe("todo '{*}' 'x; touch /tmp/p'");
  });

  it("{*} の probe は何個でも引数を受け、QA にもそう示す", () => {
    const cli = { name: "cli", kind: "exec" as const, command: "node cli.js {*}" };
    expect(probeArity(cli)).toEqual({ min: 0, max: Number.POSITIVE_INFINITY });
    expect(describeProbe(cli)).toContain("separate args");
    const example = parseRigManifest(JSON.parse(readFileSync(new URL("../../../fixed-layer/examples/rigs/acme__shop.json", import.meta.url), "utf8")) as unknown);
    expect(example.probes.find((p) => p.name === "cli")).toMatchObject({ command: "node cli.js {*}" });
  });
});
