import { describe, expect, it } from "vitest";
import { describeProbe, parseRigManifest, probeArity } from "@formica/core";
import { stepsProblem } from "../src/roles/qa.ts";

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
    expect(describeProbe(rig.probes[0]!)).toContain("exactly 1 argument");
    expect(describeProbe(rig.probes[4]!)).toContain("browser");
  });

  it("rig に無い probe を指す step は、report_missing_probe を勧めて断る", () => {
    expect(stepsProblem(rig, [{ pattern: "^I count the products$", probe: "count" }])).toContain("report_missing_probe");
  });

  it("引数の数が合わない step は断る。捕獲の数も引数の数として数える", () => {
    expect(stepsProblem(rig, [{ pattern: "^I count the products$", probe: "search" }])).toContain("exactly 1");
    expect(stepsProblem(rig, [{ pattern: "^I run (\\w+) with (\\w+)$", probe: "cli" }])).toContain("passes 2");
    expect(stepsProblem(rig, [{ pattern: "^I list$", probe: "list", args: ["extra"] }])).toContain("passes 1");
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
