import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { MemoryStorage } from "@earendil-works/pi-durable";
import { GitHubClient } from "@formica/connectors";
import { MemoryObjectStore, textOf, type SessionDirectory } from "@formica/core";
import { MockGitHub } from "@formica/mocks";
import { LocalDaemonProvider, SandboxRouter } from "@formica/sandbox";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { describe, expect, it } from "vitest";
import { exampleRules } from "../../core/test/rules.ts";
import { TOOL_CATALOG } from "../src/catalog.ts";
import { RequestDoc } from "../src/docs.ts";
import { createRemoteReplyTask } from "../src/remote.ts";
import { plannerRole } from "../src/roles/planner.ts";
import { pmRole } from "../src/roles/pm.ts";

const lintDir = fileURLToPath(new URL("../../../fixed-layer/examples/lint/", import.meta.url));

async function exampleLint(): Promise<MemoryObjectStore> {
  const fixed = new MemoryObjectStore();
  for (const name of readdirSync(lintDir)) await fixed.put(`lint/${name}`, readFileSync(join(lintDir, name), "utf8"));
  return fixed;
}

const full = {
  title: "Search",
  intent: "Clerks find a product without scrolling.",
  userStories: ["As a clerk, I search by name."],
  requirements: ["The CLI has a search command."],
  successCriteria: ["Every match is found."],
  boundaries: { always: ["Keep commands working."], askFirst: ["Changing the data format."], never: ["Add a network dependency."] },
};

let pms = 0;

async function pmWith(fixed: MemoryObjectStore, calls: Record<string, unknown>[]) {
  const provider = `faux-pm-lint-${++pms}`;
  // 固定層を渡すと、PM は固定層の prompt で開く。
  await fixed.put("prompts/pm.md", readFileSync(fileURLToPath(new URL("../../../fixed-layer/examples/prompts/pm.md", import.meta.url)), "utf8"));
  const files = await loadPolicyFiles();
  const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
  const github = new MockGitHub({ token: "ghs_app", adminToken: "admin", webhookSecret: "whsec", appLogin: "formica[bot]", apps: { ghs_pm: "formica-pm[bot]" } });
  const seed = mkdtempSync(join(tmpdir(), "formica-seed-"));
  writeFileSync(join(seed, "a.txt"), "a\n");
  github.createRepo("acme/shop", seed);
  const server = await github.listen(0);
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const dependency = await github.openIssue("acme/shop", { title: "Catalog", body: "List products.", user: "alice" });
  const issue = await github.openIssue("acme/shop", { title: "Search", body: "Find products.", user: "alice" });
  await github.label("acme/shop", issue, "formica:triaged", "formica-triage[bot]");
  const faux = fauxProvider({ provider });
  faux.setResponses([...calls.map((args) => fauxAssistantMessage(fauxToolCall("write_spec", { repo: "acme/shop", number: issue, ...args }), { stopReason: "toolUse" })), fauxAssistantMessage("Done.")]);
  const models = createModels();
  models.setProvider(faux.provider);
  const services = { sessionId: "pm", directory: { create: () => Promise.resolve(), send: () => Promise.resolve() } as unknown as SessionDirectory };
  const role = pmRole({
    models,
    model: { provider, modelId: faux.getModel().id },
    rules: () => exampleRules,
    policy: () => policy,
    objects: new MemoryObjectStore(),
    fixed,
    router: new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 }),
    configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) },
    identity: { login: "formica-pm[bot]", github: new GitHubClient({ baseUrl: url, token: () => Promise.resolve("ghs_pm") }), git: { baseUrl: url, token: () => Promise.resolve("ghs_pm") } },
    colleagues: { pm: "formica-pm[bot]", triage: "formica-triage[bot]", planner: "formica-planner[bot]", qa: "formica-qa[bot]" },
  } as never);
  const opened = await role.open({ sessionId: "pm", storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
  return {
    dependency,
    async run() {
      try {
        const root = await opened.harness.root(context);
        await (await root.submit({ type: "input", content: "Write the spec." }, context)).wait(context);
        const { items } = await root.entries({ order: "ascending" }, 500, undefined, context);
        const specs = github.issues("acme/shop").find((i) => i.number === issue)?.comments.filter((c) => c.body.startsWith("<!-- formica:spec -->")) ?? [];
        return { transcript: JSON.stringify(items), specs };
      } finally {
        await opened.harness.close(context);
        await github.close();
      }
    },
  };
}

describe("the fixed layer's spec lint in write_spec", { timeout: 60_000 }, () => {
  it("refuses a spec the policy denies with the lines and rules, then writes a fixed one with its warnings", async () => {
    const fixed = await exampleLint();
    const many = Array.from({ length: 26 }, (_, i) => `Requirement ${i + 1}.`);
    const { intent: _, ...noIntent } = full;
    // 依存する Issue の番号は mock の最初の Issue。99 は無い。
    const h = await pmWith(fixed, [
      { ...noIntent, dependsOn: [99] },
      { ...full, requirements: many, dependsOn: [1] },
    ]);
    expect(h.dependency).toBe(1);
    const { transcript, specs } = await h.run();
    expect(transcript).toContain("the fixed layer's spec lint refused it");
    expect(transcript).toContain("1: [spec/section] the spec has no ## Intent section");
    expect(transcript).toMatch(/\d+: \[spec\/depends-on\] depends on #99, which does not exist in acme\/shop/);
    expect(transcript).toContain("The fixed layer's spec lint warns");
    expect(transcript).toMatch(/\[spec\/too-many-requirements\] the spec has 26 functional requirements/);
    // 断った spec は載らず、直した spec だけが載る。
    expect(specs).toHaveLength(1);
    expect(specs[0]!.body).toContain("## Intent");
  });

  it("does not write the spec when the policy cannot be evaluated", async () => {
    const fixed = new MemoryObjectStore();
    await fixed.put("lint/spec.rego", "package formica.lint.spec\n\ndeny contains x if {\n");
    const { transcript, specs } = await (await pmWith(fixed, [full])).run();
    expect(transcript).toContain("the fixed layer's spec lint failed. A person must fix the policy.");
    expect(specs).toHaveLength(0);
  });

  it("writes the spec unchecked when the fixed layer has no lint/", async () => {
    const { intent: _, ...noIntent } = full;
    const { specs } = await (await pmWith(new MemoryObjectStore(), [noIntent])).run();
    expect(specs).toHaveLength(1);
  });
});

describe("the fixed layer's plan lint in write_plan", { timeout: 60_000 }, () => {
  it("refuses a plan the policy denies, then records a fixed one and tells the planner its warnings", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const fixed = await exampleLint();
    const objects = new MemoryObjectStore();
    const faux = fauxProvider({ provider: "faux-planner-lint" });
    const step = (n: number) => ({ title: `Step ${n}`, detail: "Change one thing." });
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("write_plan", { items: [{ title: "Add a search command", detail: "" }, step(2)] }), { stopReason: "toolUse" }),
      fauxAssistantMessage(
        fauxToolCall("write_plan", {
          items: [step(1), step(2), step(3), step(4), { title: "Run every check", detail: "Make the unit tests and the first-visit charter (now on because cli/package.json exists) all pass." }],
          confidence: "high",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Planned."),
    ]);
    const models = createModels();
    models.setProvider(faux.provider);
    const sessionId = "planner-acme-shop-7-1";
    const services = { sessionId, directory: { create: () => Promise.resolve(), send: () => Promise.resolve() } as unknown as SessionDirectory };
    const role = plannerRole({
      models,
      model: { provider: "faux-planner-lint", modelId: faux.getModel().id },
      rules: () => exampleRules,
      policy: () => policy,
      objects,
      fixed,
      router: new SandboxRouter({ provider: new LocalDaemonProvider(), pool: "node", idleMs: 60_000 }),
      configs: { active: () => Promise.resolve(undefined), history: () => Promise.resolve([]) },
    } as never);
    const opened = await role.open({ sessionId, storage: new MemoryStorage() as never, services, replyTask: createRemoteReplyTask(services), onWake: () => undefined }, context);
    try {
      const root = await opened.harness.root(context);
      await opened.harness.commit(async (tx) => {
        (await tx.doc(RequestDoc, root.id)).data = { repo: "acme/shop", number: 7, spec: "<!-- formica:spec -->\n# Feature Specification: Search\n" };
      }, context);
      await (await root.submit({ type: "input", content: "Plan issue #7 of acme/shop." }, context)).wait(context);
      const { items } = await root.entries({ order: "ascending" }, 500, undefined, context);
      const transcript = JSON.stringify(items);
      expect(transcript).toContain("The fixed layer's plan lint refused the plan");
      expect(transcript).toContain("1: [plan/empty-detail]");
      expect(transcript).toContain("Recorded 5 items.");
      expect(transcript).toContain("5: [plan/foreign-check]");
      expect(transcript).toContain("5: [plan/too-many-items] the plan has 5 items but the builder has 8 runs");
      const plan = JSON.parse(textOf(await objects.get(`plans/${sessionId}.json`)) ?? "[]") as { title: string }[];
      expect(plan.map((i) => i.title)).toEqual(["Step 1", "Step 2", "Step 3", "Step 4", "Run every check"]);
    } finally {
      await opened.harness.close(context);
    }
  });
});
