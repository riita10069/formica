import type { Server } from "node:http";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { DirectoryObjectStore } from "@formica/adapters";
import { Connector, GitHubClient, SlackClient, startWebhookServer } from "@formica/connectors";
import { MemoryBus, MemoryObjectStore, textOf } from "@formica/core";
import { BacklogDoc, startFormica, TOOL_CATALOG, WELL_KNOWN_SESSIONS } from "@formica/harness";
import { MockGitHub, MockSlack } from "@formica/mocks";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider } from "@formica/sandbox";
import { createPool } from "@formica/storage-postgres";
import { afterAll, describe, expect, inject, it } from "vitest";
import { exampleRules } from "../packages/core/test/rules.ts";
import { createBrain, type BrainLog } from "./brain.ts";

const port = (server: Server) => (server.address() as { port: number }).port;
const pool = createPool({ connectionString: inject("pgUrl"), max: 40 });
afterAll(() => pool.end());

describe("Inner Loop on the mocks", () => {
  it("turns a trusted person's issue into a merged pull request with a fake model", async () => {
    const schema = `formica_e2e_${Date.now()}`;
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const bus = new MemoryBus();
    const objects = new MemoryObjectStore();
    const holdout = new MemoryObjectStore();
    const fixed = new DirectoryObjectStore(fileURLToPath(new URL("../fixed-layer/examples/", import.meta.url)));

    const connector = new Connector({ bus, objects, rules: { selfGitHub: ["formica[bot]"], selfSlack: ["UFORMICA"], dropTypes: [] } });
    const hook = await startWebhookServer({ connector, secrets: { get: () => Promise.resolve("whsec") } }, { port: 0 });
    const github = new MockGitHub({
      token: "ghs_formica",
      adminToken: "admin",
      webhookSecret: "whsec",
      appLogin: "formica[bot]",
      webhookUrl: `http://127.0.0.1:${port(hook)}/webhooks/github`,
      ciDelayMs: 50,
    });
    github.createRepo("acme/shop", fileURLToPath(new URL("./fixtures/shop/", import.meta.url)));
    const githubServer = await github.listen(0);
    const githubUrl = `http://127.0.0.1:${port(githubServer)}`;
    const slack = new MockSlack({ botToken: "xoxb", appToken: "xapp", adminToken: "admin", botUserId: "UFORMICA" });
    const slackServer = await slack.listen(0);

    const log: BrainLog = { calls: [] };
    const faux = fauxProvider({ provider: "faux-e2e", models: [{ id: "brain", contextWindow: 200_000 }] });
    faux.setResponses(Array.from({ length: 400 }, () => createBrain(log)));
    const models = createModels();
    models.setProvider(faux.provider);

    const sandboxes = new LocalDaemonProvider();
    const formica = await startFormica({
      pool,
      schema,
      holder: "e2e",
      roles: ["triage", "pm", "qa", "planner", "builder", "judge", "publisher"],
      models,
      model: { provider: "faux-e2e", modelId: "brain" },
      rules: () => exampleRules,
      policy: () => policy,
      objects,
      holdout,
      fixed,
      sandboxes,
      formicaRepo: "acme/formica",
      sandboxPool: "node",
      github: new GitHubClient({ baseUrl: githubUrl, token: () => Promise.resolve("ghs_formica") }),
      git: { baseUrl: githubUrl, token: () => Promise.resolve("ghs_formica") },
      slack: new SlackClient({ baseUrl: `http://127.0.0.1:${port(slackServer)}/api`, token: () => Promise.resolve("xoxb") }),
      bus,
      idleGraceMs: 60_000,
      pollMs: 10,
      // FORMICA_E2E_DEBUG を付けて流すと、worker の出来事を表示する。
      ...(process.env.FORMICA_E2E_DEBUG === undefined ? {} : { log: (m: string, f?: Record<string, unknown>) => console.log(m, JSON.stringify(f ?? {})) }),
    });
    try {
      // 人間が関わるのは GitHub の Issue を立てることだけ。エージェントに prompt は与えない。
      await github.openIssue("acme/shop", { title: "Search products", body: "Clerks need to find products by part of their name.", user: "alice" });

      const pm = () => formica.workers.get("pm")!.harness(WELL_KNOWN_SESSIONS.pm);
      const backlog = async () => {
        const harness = pm();
        if (harness === undefined) return [];
        const root = await harness.root(context);
        return (await harness.snapshot(BacklogDoc, root.id, context))?.items ?? [];
      };
      for (let i = 0; i < Number(process.env.FORMICA_E2E_ROUNDS ?? 3000); i++) {
        await formica.tick(context);
        const items = await backlog();
        if (items.some((item) => item.status === "done" || item.status === "failed")) break;
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const items = await backlog();
      if (process.env.FORMICA_E2E_DEBUG !== undefined) console.log(JSON.stringify(log.calls), JSON.stringify(items), github.deliveries.length);
      expect(items).toHaveLength(1);
      expect(items[0]).toMatchObject({ key: "acme/shop#1", status: "done" });
      // 終わった task は、依頼した session を閉じ、sandbox と作業領域をすべて手放す。
      for (let i = 0; i < 500 && sandboxes.held.length > 0; i++) {
        await formica.tick(context);
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(sandboxes.held).toEqual([]);
      expect(sandboxes.claims.length).toBeGreaterThan(0);
      // 検索が main に merge されている。
      expect(github.fileOnBranch("acme/shop", "main", "cli.js")).toContain('command === "search"');
      expect(github.recorded.map((r) => r.action)).toEqual(["pull_request.create", "pull_request.merge"]);
      // scenario は holdout にだけあり、builder と planner は holdout の道具を一度も呼んでいない。
      expect(textOf(await holdout.get("holdout/tasks/acme/shop/acme/shop#1/search.feature"))).toContain("Scenario:");
      expect(log.calls.filter((c) => (c.role === "builder" || c.role === "planner" || c.role === "pm") && c.tool === "read_scenarios")).toEqual([]);
      // spec には受け入れ条件が入らない。
      const spec = textOf(await objects.get((await objects.list("specs/"))[0]!)) ?? "";
      expect(spec).not.toMatch(/Given|Scenario/);
      expect(log.calls.map((c) => `${c.role}:${c.tool}`)).toEqual(
        expect.arrayContaining([
          "triage:propose_candidate",
          "pm:dispatch",
          "qa:append_scenario",
          "planner:write_plan",
          "builder:write",
          "builder:review",
          "judge:run_scenarios",
        ]),
      );
    } finally {
      await formica.stop();
      await github.close();
      await slack.close();
      hook.close();
    }
  });
});
