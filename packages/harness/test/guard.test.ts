import { defineExtension, defineTool } from "@earendil-works/pi-durable";
import { obj } from "@earendil-works/pi-schema";
import { parseFixedLayerRules, type FixedLayerRules } from "@formica/core";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { JustBashEnv } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { CodingExtension } from "../src/extensions/coding.ts";
import { createGuardExtension } from "../src/extensions/guard.ts";
import { fileURLToPath } from "node:url";
import { StdioTransport } from "@earendil-works/pi-mcp";
import { createMcpExtension } from "../src/extensions/mcp.ts";
import { harnessWith } from "./helpers.ts";

const readScenarios = defineTool({
  name: "read_scenarios",
  description: "test double of the judge's holdout reader",
  parameters: obj({}),
  execute: () => Promise.resolve({ output: [{ type: "text" as const, text: "Scenario: secret" }] }),
});

describe("guard extension", () => {
  it("checks every tool call against the Cedar policy before it runs", async () => {
    const files = await loadPolicyFiles();
    let rules: FixedLayerRules = parseFixedLayerRules(JSON.stringify(exampleRules));
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules, tools: TOOL_CATALOG });
    const audit: { tool: string; allowed: boolean }[] = [];
    const guard = createGuardExtension({
      role: "builder",
      loop: "inner",
      policy: () => policy,
      rules: () => rules,
      audit: (entry) => audit.push(entry),
    });
    const h = await harnessWith({
      extensions: [CodingExtension, defineExtension({ name: "holdout", tools: [readScenarios] }), guard],
      env: () => new JustBashEnv(),
    });
    try {
      const first = await h.call([
        { name: "find", args: { pattern: "*" } },
        { name: "read_scenarios", args: {} },
      ]);
      expect(first.results[0]!.isError).toBe(false);
      expect(first.results[1]!.isError).toBe(true);
      expect(first.results[1]!.text).toContain("refuses read_scenarios for builder");
      expect(first.results[1]!.text).not.toContain("Scenario: secret");

      // 停止スイッチを入れると、次の呼び出しから拒む。
      rules = { ...rules, stop: { ...rules.stop, inner: true } };
      const stopped = await h.call([{ name: "find", args: { pattern: "*" } }]);
      expect(stopped.results[0]!.isError).toBe(true);
      expect(audit.map((entry) => [entry.tool, entry.allowed])).toEqual([
        ["find", true],
        ["read_scenarios", false],
        ["find", false],
      ]);
    } finally {
      await h.close();
    }
  });

  it("checks MCP tools against the same policy, by the group the server was given", async () => {
    const files = await loadPolicyFiles();
    const rules: FixedLayerRules = parseFixedLayerRules(JSON.stringify(exampleRules));
    const fake = fileURLToPath(new URL("./fixtures/fake-mcp.mjs", import.meta.url));
    const mcp = await createMcpExtension({
      servers: [{ name: "issues", location: "harness", url: "http://mcp-proxy/servers/issues/mcp", group: "pm" }],
      connectHarness: () => new StdioTransport({ command: process.execPath, args: [fake] }),
    });
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules, tools: [...TOOL_CATALOG, ...mcp.descriptors] });
    const call = async (role: "builder" | "pm") => {
      const guard = createGuardExtension({ role, loop: "inner", policy: () => policy, rules: () => rules });
      const h = await harnessWith({ extensions: [mcp.extension, guard] });
      try {
        return (await h.call([{ name: "mcp__issues__echo", args: { text: "hi" } }])).results[0]!;
      } finally {
        await h.close();
      }
    };
    try {
      // pm の道具として渡したサーバーの道具は、builder には使わせない。
      expect(await call("builder")).toMatchObject({ isError: true });
      expect(await call("pm")).toEqual({ text: "echo: hi", isError: false });
    } finally {
      await mcp.close();
    }
  });
});
