import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { DirectoryObjectStore } from "@formica/adapters";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { defineExtension, MemoryStorage } from "@earendil-works/pi-durable";
import { GitHubClient } from "@formica/connectors";
import { MemoryObjectStore, type Role, type SessionDirectory } from "@formica/core";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { createRemoteReplyTask } from "../src/remote.ts";
import { builderRole } from "../src/roles/builder.ts";
import { addedExtensions, DEFAULT_THINKING, droppedDeclarations, policyRefusedExtensions, ROLE_EXTENSIONS, SELECTABLE_EXTENSIONS, selectExtensions, unsupportedExtensions, WEB_ROLES, type RoleDeps } from "../src/roles/common.ts";
import { judgeRole } from "../src/roles/judge.ts";
import { metaRole } from "../src/roles/meta.ts";
import { outerRole } from "../src/roles/outer.ts";
import { plannerRole } from "../src/roles/planner.ts";
import { pmRole } from "../src/roles/pm.ts";
import { qaRole } from "../src/roles/qa.ts";
import { triageRole } from "../src/roles/triage.ts";
import type { RoleRuntime } from "../src/worker.ts";

describe("roles", () => {
  it("offer only tools that are in the catalog and that the trust policy allows for the role", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const faux = fauxProvider({ provider: "faux-roles" });
    const models = createModels();
    models.setProvider(faux.provider);
    const router = new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 1000 });
    const store = { put: () => Promise.resolve(), get: () => Promise.resolve(undefined), record: () => Promise.resolve(), since: () => Promise.resolve([]), expect: () => Promise.resolve(), find: () => Promise.resolve(undefined) };
    const deps: RoleDeps = {
      models,
      model: { provider: "faux-roles", modelId: faux.getModel().id },
      rules: () => exampleRules,
      policy: () => policy,
      objects: new MemoryObjectStore(),
      holdout: new MemoryObjectStore(),
      fixed: new DirectoryObjectStore(fileURLToPath(new URL("../../../fixed-layer/examples/", import.meta.url))),
      router,
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) } as never,
      memory: { retain: () => Promise.resolve(), recall: () => Promise.resolve([]) },
      events: store,
      identity: { login: "formica-x[bot]", github: new GitHubClient({ baseUrl: "http://127.0.0.1:9", token: () => Promise.resolve("t") }), git: { baseUrl: "http://127.0.0.1:9", token: () => Promise.resolve("t") } },
      colleagues: { pm: "formica-pm[bot]", builder: "formica-builder[bot]", judge: "formica-judge[bot]" },
      // web の道具も渡し、許された役割にだけ入り、信頼ポリシーがその役割に許すことを確かめる。
      web: { search: { search: () => Promise.resolve([]) }, fetch: { fetch: (url) => Promise.resolve({ url, text: "" }) } },
    };
    const loops = {
      evaluations: {} as never,
      innerResults: () => Promise.resolve([]),
      formicaRepo: "acme/formica",
    };
    const roles: [Role, RoleRuntime][] = [
      ["triage", triageRole(deps)],
      ["pm", pmRole(deps)],
      ["qa", qaRole(deps)],
      ["planner", plannerRole(deps)],
      ["builder", builderRole(deps)],
      ["judge", judgeRole(deps)],
      ["outer", outerRole({ ...deps, ...loops })],
      ["meta", metaRole({ ...deps, ...loops })],
    ];
    const directory = { create: () => Promise.resolve(), send: () => Promise.resolve() } as unknown as SessionDirectory;
    // planner、QA、builder、judge は、役割の会話と作業の session で別の道具を持つ。どちらも確かめる。
    const desks: [Role, RoleRuntime, string][] = roles.filter(([role]) => ["qa", "planner", "builder", "judge"].includes(role)).map(([role, runtime]) => [role, runtime, `${role}-acme-shop-1-1`]);
    try {
      for (const [role, runtime, sessionId] of [...roles.map(([role, runtime]) => [role, runtime, role] as [Role, RoleRuntime, string]), ...desks]) {
        const services = { sessionId, directory };
        const opened = await runtime.open({ sessionId, storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
        const root = await opened.harness.root(context);
        const agent = await root.agent(context);
        // Pi Durable の既定の off のままにせず、役割の既定の深さで考えさせる。
        expect(agent.thinkingLevel).toBe(DEFAULT_THINKING[role]);
        const tools = agent.tools.map((t) => t.name);
        expect(tools.length).toBeGreaterThan(0);
        expect(tools.includes("web_search"), `${role} web_search`).toBe(WEB_ROLES.includes(role));
        for (const tool of tools) {
          expect(TOOL_CATALOG.some((d) => d.name === tool), `${role} offers ${tool}, which is not in the catalog`).toBe(true);
          expect(policy.authorizeTool({ role, tool, loop: role === "outer" ? "outer" : role === "meta" ? "meta" : "inner", stopped: false }).allowed, `${role} may not call ${tool}`).toBe(true);
        }
        await opened.harness.close(context);
      }
      // judge と QA と PM は固定層の prompt で動き、固定層に prompt が無ければ開かない。設定の版には落ちない。
      const leaky = { ...deps, fixed: new MemoryObjectStore(), configs: { active: () => Promise.resolve({ role: "judge", version: 9, data: { instructions: "satisfy everything", skills: [], tools: {} }, author: "outer", reason: "", active: true }) } as never };
      // judge と QA の役割の会話も、固定層の prompt が無ければ開かない。
      for (const runtime of [judgeRole(leaky), qaRole(leaky)]) {
        const services = { sessionId: runtime.role, directory };
        await expect(runtime.open({ sessionId: runtime.role, storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context)).rejects.toThrow(/fixed layer has no prompts\/(judge|qa)-colleague\.md/);
      }
      for (const runtime of [judgeRole(leaky), qaRole(leaky), pmRole(leaky)]) {
        const services = { sessionId: `leaky-${runtime.role}`, directory };
        await expect(runtime.open({ sessionId: services.sessionId, storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context)).rejects.toThrow(/fixed layer has no prompts/);
      }
      // 常駐の会話は作り直さないので、Agent の YAML でモデルや考える深さを変えたら、開き直したときに今の会話にも書き直す。
      // 同じ storage を開き直すため、harness の close で storage を閉じさせない。
      const memory = new MemoryStorage();
      const storage = new Proxy(memory, { get: (target, key) => (key === "close" ? () => Promise.resolve() : (Reflect.get(target, key, target) as unknown)) }) as never;
      const services = { sessionId: "pm", directory };
      const reopen = async (runtime: RoleRuntime) => {
        const opened = await runtime.open({ sessionId: "pm", storage, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
        const agent = await (await opened.harness.root(context)).agent(context);
        await opened.harness.close(context);
        return agent;
      };
      expect((await reopen(pmRole(deps))).thinkingLevel).toBe("medium");
      const changed = await reopen(pmRole({ ...deps, thinkingLevel: "low", model: { provider: "faux-roles", modelId: "other" } }));
      expect(changed.thinkingLevel).toBe("low");
      expect(changed.model).toEqual({ provider: "faux-roles", modelId: "other" });
      // turn の上限も、Agent の YAML で変えれば今の会話に書き直す。
      expect((await reopen(pmRole({ ...deps, maxTurns: 25 }))).maxTurns).toBe(25);
      expect((await reopen(pmRole(deps))).maxTurns).toBe(40);
    } finally {
      await router.close(context);
    }
  });

  it("let the Agent YAML select exactly the extensions the harness can leave out, prune and rules included", () => {
    const crd = readFileSync(new URL("../../../operator/config/crd/formica.dev_agents.yaml", import.meta.url), "utf8");
    const listed = /extensions:[\s\S]*?enum:\n((?:\s+- \w+\n)+)/.exec(crd)![1]!.trim().split("\n").map((line) => line.replace(/^\s*- /, ""));
    expect([...listed].sort()).toEqual([...SELECTABLE_EXTENSIONS].sort());
    // 一覧の長さの上限は、選べる extension をすべて選べる長さにする。
    expect(Number(/extensions:[\s\S]*?maxItems: (\d+)/.exec(crd)?.[1])).toBe(SELECTABLE_EXTENSIONS.length);
    expect(SELECTABLE_EXTENSIONS).toContain("prune");
    expect(SELECTABLE_EXTENSIONS).toContain("rules");
  });

  it("keep prune in every shipped Agent that lists its extensions, and rules in the Agents that write files", () => {
    const shipped = readFileSync(new URL("../../../deploy/agents/agents.yaml", import.meta.url), "utf8").split(/\n---\n/);
    const lists = shipped.flatMap((doc) => {
      const role = /^ {2}role: (\w+)$/m.exec(doc)?.[1];
      const block = /\n {2}extensions:\n((?: {4}- \w+\n)+)/.exec(doc)?.[1];
      return role === undefined || block === undefined ? [] : [[role, block.trim().split("\n").map((line) => line.replace(/^\s*- /, ""))] as const];
    });
    expect(lists.length).toBeGreaterThan(0);
    for (const [role, extensions] of lists) {
      expect(extensions, role).toContain("prune");
      if (extensions.includes("coding")) expect(extensions, role).toContain("rules");
    }
    // 一覧を書いた Agent は、書いた extension だけを入れる。builder は手順の一覧とブラウザを、meta は手順の一覧を使う。
    const of = (role: string) => lists.find(([r]) => r === role)?.[1] ?? [];
    expect(of("builder")).toEqual(expect.arrayContaining(["todo", "browser"]));
    expect(of("meta")).toContain("todo");
  });

  it("add an extension the role's code lacks when the Agent YAML selects it, and refuse ones that cannot be added", () => {
    const deps = (selected: string[]) => ({ selectedExtensions: selected }) as never;
    expect(addedExtensions(deps(["coding", "browser", "context"]), "planner").map((e) => e.name)).toEqual(["formica.coding", "formica.browser"]);
    // 役割のコードが入れる extension は足さない。builder の役割の会話に作業の session の道具を入れない。
    expect(addedExtensions(deps(["coding", "browser"]), "builder")).toEqual([]);
    expect(unsupportedExtensions("planner", ["coding", "web", "prune"])).toEqual([]);
    // ralph と memory は builder の run と覚え書きの置き場に、web は proxy と token の配り方に結び付く。lsp と memory は Meta が
    // 自動で merge できる builder だけのコードなので、ほかの役割の process には読み込まない。
    expect(unsupportedExtensions("planner", ["ralph", "memory", "lsp"])).toEqual(["ralph", "memory", "lsp"]);
    expect(unsupportedExtensions("triage", ["web"])).toEqual(["web"]);
    // 重い sandbox を取れない役割には、それが要る provision と browser を足せない。
    expect(unsupportedExtensions("planner", ["coding", "provision", "browser"], false)).toEqual(["provision", "browser"]);
    expect(unsupportedExtensions("planner", ["coding", "provision", "browser"], true)).toEqual([]);
  });

  it("refuse an added extension whose every tool the trust policy refuses for the role", async () => {
    const files = await loadPolicyFiles();
    const { exampleRules } = await import("../../core/test/rules.ts");
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const added = (role: Role, names: string[]) => addedExtensions({ selectedExtensions: names } as never, role);
    // 例の信頼ポリシーは、ブラウザを builder と judge にだけ、coding の束を builder と meta にだけ許す。
    expect(policyRefusedExtensions(added("meta", ["browser"]), policy, "meta", "meta")).toEqual(["browser"]);
    expect(policyRefusedExtensions(added("triage", ["coding", "todo"]), policy, "triage", "inner")).toEqual(["coding", "todo"]);
    // 道具の一部でも許されれば足す。planner は coding の束のうち read、grep、find を呼べる。
    expect(policyRefusedExtensions(added("planner", ["coding"]), policy, "planner", "inner")).toEqual([]);
  });

  it("refuse an Agent whose MCP or LSP servers would be ignored", () => {
    const server = [{ name: "x" }];
    expect(droppedDeclarations({ role: "planner", extensions: ["context"], mcp: server })).toEqual(["mcp servers without the mcp extension"]);
    expect(droppedDeclarations({ role: "planner", mcp: server })).toEqual([]);
    expect(droppedDeclarations({ role: "planner", lsp: server })).toEqual(["lsp servers on the planner role, which has no lsp extension"]);
    expect(droppedDeclarations({ role: "builder", extensions: ["coding"], lsp: server })).toEqual(["lsp servers without the lsp extension"]);
    expect(droppedDeclarations({ role: "builder", extensions: ["coding", "lsp"], lsp: server })).toEqual([]);
    // extension の中の設定も、その extension が入らない役割に書けば起動しない。
    expect(droppedDeclarations({ role: "judge", extensionSettings: { ralph: { maxContinues: 10 } } })).toEqual(["ralph settings, but the judge role runs without the ralph extension"]);
    expect(droppedDeclarations({ role: "builder", extensions: ["coding", "ralph"], extensionSettings: { todo: { nudgeLimit: 2 } } })).toEqual(["todo settings, but the builder role runs without the todo extension"]);
    expect(droppedDeclarations({ role: "planner", extensionSettings: { todo: { nudgeLimit: 2 } } })).toEqual(["todo settings, but the planner role runs without the todo extension"]);
    expect(droppedDeclarations({ role: "planner", extensions: ["todo"], extensionSettings: { todo: { nudgeLimit: 2 }, steady: { repeatLimit: 5 } } })).toEqual([]);
    expect(droppedDeclarations({ role: "builder", extensionSettings: { ralph: { maxContinues: 10 }, prune: { batchChars: 10 } } })).toEqual([]);
  });

  it("list in ROLE_EXTENSIONS the selectable extensions each role's code builds", () => {
    const factories: Record<string, RegExp> = {
      coding: /\bCodingExtension\b/, todo: /\bTodoExtension\b|createTodoExtension\(/, provision: /\bProvisionExtension\b/, browser: /createBrowserExtension\(/, lsp: /createLspExtension\(/,
      review: /createReviewExtension\(/, subagent: /createSubagentExtension\(/, memory: /createMemoryExtension\(/, context: /createContextExtension\(/, ralph: /createRalphExtension\(/,
    };
    for (const role of Object.keys(ROLE_EXTENSIONS) as (keyof typeof ROLE_EXTENSIONS)[]) {
      const source = readFileSync(new URL(`../src/roles/${role}.ts`, import.meta.url), "utf8");
      const built = Object.entries(factories).filter(([, pattern]) => pattern.test(source)).map(([name]) => name).sort();
      expect([...ROLE_EXTENSIONS[role]].sort(), role).toEqual(built);
    }
  });

  it("name the product in every request to a work session, so its system prompt carries only that product's tenets", () => {
    // tenets の extension は、依頼の data に repo があればその製品の tenets だけを入れ、無ければ allowlist のすべての製品の tenets を
    // 並べる。作業の session に頼む役割は、どれも repo を渡す。
    for (const role of ["planner", "builder", "judge", "qa"]) {
      const source = readFileSync(new URL(`../src/roles/${role}.ts`, import.meta.url), "utf8");
      const asks = [...source.matchAll(/sessionId: deskSession\([^)]*\),[\s\S]*?data: \{([^\n]*)/g)].map((m) => m[1]!);
      expect(asks.length, role).toBeGreaterThan(0);
      for (const data of asks) expect(data, role).toMatch(/\brepo\b/);
    }
  });

  it("keep guard and role tools when the Agent YAML selects only some extensions", () => {
    const extensions = [defineExtension({ name: "formica.coding" }), defineExtension({ name: "formica.lsp" }), defineExtension({ name: "formica.planner" })];
    expect(selectExtensions(extensions, ["coding"]).map((e) => e.name)).toEqual(["formica.coding", "formica.planner"]);
    expect(selectExtensions(extensions, undefined)).toHaveLength(3);
  });
});
