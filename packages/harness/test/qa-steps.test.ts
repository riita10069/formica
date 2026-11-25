import { describe, expect, it } from "vitest";
import { describeProbe, parseRigManifest, probeArity } from "@formica/core";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { missingProbeComment, missingProbesOf, probeList, reportMissingProbe, stepsProblem } from "../src/roles/qa.ts";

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
  it("report_missing_probe は振る舞いを作業の結果に足していく", async () => {
    const value: Record<string, unknown> = {};
    const api = {
      conversationId: "c1",
      commit: async (fn: (tx: unknown) => Promise<void>) => fn({ doc: () => Promise.resolve({ value }) }),
    };
    const run = (behavior: string) => reportMissingProbe.execute({ behavior }, api as never, BACKGROUND_CONTEXT);
    const first = await run("running the new count command");
    await run("opening the product page");
    expect(JSON.stringify(first)).toContain("Do not write steps");
    expect(missingProbesOf(value)).toEqual(["running the new count command", "opening the product page"]);
  });

  it("結果に残った振る舞いだけを読み、空の値と文字でない値は捨てる", () => {
    expect(missingProbesOf(undefined)).toEqual([]);
    expect(missingProbesOf({ missingProbes: ["a", " ", 3, "b"] })).toEqual(["a", "b"]);
  });

  it("Issue のコメントは振る舞いを一行ずつ並べ、人が probe を足す固定層の rig を名指す", () => {
    const comment = missingProbeComment("acme/shop", ["running the\ncount command"]);
    expect(comment).toContain("- running the count command\n");
    expect(comment).toContain("rigs/acme__shop.json in the fixed layer");
  });
});
