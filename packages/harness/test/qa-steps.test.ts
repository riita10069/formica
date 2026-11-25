import { describe, expect, it } from "vitest";
import { describeProbe, parseRigManifest, probeArity } from "@formica/core";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { MemoryObjectStore } from "@formica/core";
import { missingProbeComment, missingProbeCount, missingProbeOnce, missingProbeTool, probeList, stepsProblem } from "../src/roles/qa.ts";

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
