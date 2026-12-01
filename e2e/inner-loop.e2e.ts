import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { DirectoryObjectStore } from "@formica/adapters";
import { MemoryObjectStore, textOf } from "@formica/core";
import { MOCK_LOGINS, MockFactory, TOOL_CATALOG } from "@formica/harness";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { LocalDaemonProvider } from "@formica/sandbox";
import { createPool } from "@formica/storage-postgres";
import { afterAll, describe, expect, inject, it } from "vitest";
import { exampleRules } from "../packages/core/test/rules.ts";
import { createBrain, type BrainLog } from "./brain.ts";

const pool = createPool({ connectionString: inject("pgUrl"), max: 40 });
afterAll(() => pool.end());

describe("Inner Loop on the mocks", () => {
  it("turns a trusted person's issue into a merged pull request, with each role finding its own work on GitHub", async () => {
    const files = await loadPolicyFiles();
    const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
    const holdout = new MemoryObjectStore();
    const objects = new MemoryObjectStore();
    const fixed = new DirectoryObjectStore(fileURLToPath(new URL("../fixed-layer/examples/", import.meta.url)));

    const log: BrainLog = { calls: [] };
    const faux = fauxProvider({ provider: "faux-e2e", models: [{ id: "brain", contextWindow: 200_000 }] });
    faux.setResponses(Array.from({ length: 2000 }, () => createBrain(log)));
    const models = createModels();
    models.setProvider(faux.provider);

    const sandboxes = new LocalDaemonProvider();
    const factory = await MockFactory.start({
      pool,
      schema: `formica_e2e_${Date.now()}`,
      models,
      model: { provider: "faux-e2e", modelId: "brain" },
      rules: () => exampleRules,
      policy: () => policy,
      fixed,
      repos: [{ name: "acme/shop", dir: fileURLToPath(new URL("./fixtures/shop/", import.meta.url)) }],
      objects,
      holdout,
      sandboxes,
      // FORMICA_E2E_DEBUG を付けて流すと、worker の出来事を表示する。
      ...(process.env.FORMICA_E2E_DEBUG === undefined ? {} : { log: (m: string, f?: Record<string, unknown>) => console.log(m, JSON.stringify(f ?? {})) }),
    });
    try {
      // 人間が関わるのは GitHub の Issue を立てることだけ。どの役割にも仕事を頼まず、役割どうしも直接は頼まない。
      await factory.openIssue("acme/shop", { title: "Search products", body: "Clerks need to find products by part of their name.", user: "alice" });
      await factory.run(Number(process.env.FORMICA_E2E_ROUNDS ?? 4000), 1);
      const { tasks } = await factory.results();
      if (process.env.FORMICA_E2E_DEBUG !== undefined) console.log(JSON.stringify(log.calls), JSON.stringify(factory.github.recorded.map((r) => r.action)));
      expect(tasks).toEqual([{ key: "acme/shop#1", status: "done", satisfaction: 1 }]);
      // 終わった作業は、作業の session を閉じ、sandbox と作業領域をすべて手放す。
      for (let i = 0; i < 500 && sandboxes.held.length > 0; i++) {
        await factory.formica.tick();
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(sandboxes.held).toEqual([]);
      // judge は builder の sandbox を使わず、採点のたびに新しい sandbox を取る。
      const builderClaims = sandboxes.claims.filter((k) => k.startsWith("builder"));
      const judgeClaims = sandboxes.claims.filter((k) => k.startsWith("judge"));
      expect(builderClaims.length).toBeGreaterThan(0);
      // 本物の toolchain が要るのは builder と judge の作業だけで、triage と PM と planner と QA は軽い sandbox で済ませる。
      expect(sandboxes.claims.filter((k) => !k.startsWith("builder") && !k.startsWith("judge"))).toEqual([]);
      expect(new Set(judgeClaims).size).toBe(2);
      expect(judgeClaims.some((k) => builderClaims.includes(k))).toBe(false);
      // 検索が main に merge されている。merge したのは ruleset の条件がそろったときの GitHub で、どの役割の App でもない。
      expect(factory.github.fileOnBranch("acme/shop", "main", "cli.js")).toContain('command === "search"');
      const recorded = factory.github.recorded;
      expect(recorded.find((r) => r.action === "pull_request.create")?.detail).toMatchObject({ head: "formica/issue-1", base: "main" });
      // 最初の版は scenario を満たさないので、judge は changes requested を付け、builder は同じ PR の branch で直し、judge が
      // 直した head を approve する。
      const reviews = recorded.filter((r) => r.action === "pull_request.review").map((r) => r.detail as { state: string; by: string; body?: string; number?: number });
      expect(reviews.map((r) => `${r.by}:${r.state}`)).toEqual([`${MOCK_LOGINS.judge}:CHANGES_REQUESTED`, `${MOCK_LOGINS.judge}:APPROVED`]);
      expect(recorded.filter((r) => r.action === "pull_request.create")).toHaveLength(1);
      expect(log.calls.filter((c) => c.role === "builder" && c.tool === "revise_pull_request")).toHaveLength(1);
      // judge は直す前と後の head を別々に採点した。
      expect(new Set(reviews.map((r) => (r as { commit?: string }).commit)).size).toBe(2);
      expect(recorded.find((r) => r.action === "pull_request.auto_merge")?.detail).toMatchObject({ by: MOCK_LOGINS.builder });
      const statuses = recorded.filter((r) => r.action === "status").map((r) => r.detail as { context: string; state: string; by: string });
      expect(statuses.at(-1)).toMatchObject({ context: "formica/judge", state: "success", by: MOCK_LOGINS.judge });
      expect(statuses.some((st) => st.context === "formica/judge" && st.state === "failure")).toBe(true);
      expect(recorded.filter((r) => r.action === "pull_request.merge")).toHaveLength(1);
      // 役割は GitHub の上で合図を渡し合った。どの合図も、それを出す役割の App が付けた。
      const issue = factory.github.issues("acme/shop").find((i) => i.number === 1)!;
      expect(issue.state).toBe("closed");
      expect(issue.labels.map((l) => l.name).sort()).toEqual(["formica:held", "formica:planned", "formica:ready", "formica:scenarios", "formica:triaged"]);
      // GitHub は App の bot を Issue に割り当てないので、builder は割り当てではなく held のラベルで Issue を持った。
      expect(issue.assignees ?? []).toEqual([]);
      expect(issue.labelEvents?.filter((e) => e.label === "formica:held").at(-1)).toMatchObject({ actor: MOCK_LOGINS.builder });
      const comments = issue.comments.map((c) => `${c.user.login}: ${c.body}`);
      expect(comments.some((c) => c.startsWith(`${MOCK_LOGINS.pm}: <!-- formica:spec -->`))).toBe(true);
      expect(comments.some((c) => c.startsWith(`${MOCK_LOGINS.planner}: <!-- formica:plan -->`))).toBe(true);
      expect(comments.some((c) => c.startsWith(`${MOCK_LOGINS.qa}: <!-- formica:scenarios -->`))).toBe(true);
      // builder は Issue に一つの workpad を持ち、書き換えて進み具合を残す。
      const workpads = comments.filter((c) => c.startsWith(`${MOCK_LOGINS.builder}: <!-- formica:workpad -->`));
      expect(workpads).toHaveLength(1);
      expect(workpads[0]).toMatch(/- \[x\] /);
      // PR には、builder が自分の sandbox で通した確かめと端から端までの手順を、期待した結果ごとに残す。
      const pr = factory.github.issues("acme/shop").find((i) => i.pull_request !== undefined)!;
      const verified = pr.comments.find((c) => c.user.login === MOCK_LOGINS.builder && c.body.startsWith("<!-- formica:verified -->"));
      expect(verified?.body).toContain("lists-products (list): expected exit 0, output contains \"running shoe\"");
      // PR の本文は plan の一件ごとの進み具合と試し方を書き、動かした証拠は別の branch に置いてコメントで並べる。
      expect(pr.body).toMatch(/^Closes #\d+\n/);
      expect(pr.body).toContain("## What this pull request does");
      expect(pr.body).toMatch(/1\. \[x\] /);
      expect(pr.body).toContain("## How to try it");
      const evidence = pr.comments.find((c) => c.user.login === MOCK_LOGINS.builder && c.body.startsWith("<!-- formica:evidence -->"));
      expect(evidence?.body).toContain("### Logs");
      expect(evidence?.body).toMatch(/\/blob\/[0-9a-f]{40}\/[0-9a-f]{12}\/check-/);
      // spec には受け入れ条件が入らず、QA の知らせにも scenario の文面は入らない。judge のレビューも講評だけで、落ちた scenario
      // の文面を builder に渡さない。
      expect(comments.join("\n")).not.toMatch(/Given|Scenario:|running shoe/);
      const reviewBodies = (pr.pull_request?.reviews ?? []).map((r) => r.body ?? "");
      expect(reviewBodies).toHaveLength(2);
      // PR の builder のコメントにある "running shoe" は固定層の rig の playbook の文で、scenario ではないので、judge の文だけを見る。
      expect(reviewBodies[0]).toMatch(/Satisfaction 0\.00/);
      expect(reviewBodies.join("\n")).not.toMatch(/Given|Then|Scenario:|running shoe|searching for/);
      expect(pr.comments.filter((c) => c.user.login === MOCK_LOGINS.judge).map((c) => c.body).join("\n")).not.toMatch(/Given|Then|Scenario:|running shoe|searching for/);
      // scenario は holdout にだけあり、builder と planner と PM は holdout の道具を一度も呼んでいない。
      // planner の最初の plan は低い確信度で PM に戻り、PM が spec を書き直して合図を外し、planner が立て直した。
      const plans = comments.filter((c) => c.startsWith(`${MOCK_LOGINS.planner}: <!-- formica:plan -->`));
      expect(plans).toHaveLength(2);
      expect(plans[0]).toContain("Confidence: low.");
      expect(plans[1]).toContain("Confidence: high.");
      expect(log.calls.filter((c) => c.role === "planner" && c.tool === "make_plan")).toHaveLength(2);
      // 合図は外れたまま終わる。終わりのラベルの確かめが、formica:low-confidence の残っていないことも見る。
      // PM が受け入れ条件を書こうとした最初の spec は断られ、Issue には書き直した spec だけが残る。
      // 断られた一回と、通った一回と、低い確信度を受けて書き直した一回。Issue には通った二つの spec が残り、最後のものに足した要件がある。
      expect(log.calls.filter((c) => c.role === "pm" && c.tool === "write_spec")).toHaveLength(3);
      const specs = comments.filter((c) => c.startsWith(`${MOCK_LOGINS.pm}: <!-- formica:spec -->`));
      expect(specs).toHaveLength(2);
      expect(specs[1]).toContain("Matching ignores letter case.");
      // scenario は、QA が書いた spec の digest の置き場にある。
      const features = (await holdout.list("holdout/tasks/acme/shop/acme/shop#1/")).filter((k) => k.endsWith("/search.feature"));
      expect(features).toHaveLength(1);
      expect(features[0]).toMatch(/^holdout\/tasks\/acme\/shop\/acme\/shop#1\/[0-9a-f]{16}\/search\.feature$/);
      expect(textOf(await holdout.get(features[0]!))).toContain("Scenario:");
      expect(log.calls.filter((c) => !c.role.startsWith("judge") && c.tool === "read_scenarios")).toEqual([]);
      expect(log.calls.map((c) => `${c.role}:${c.tool}`)).toEqual(
        expect.arrayContaining([
          "triage:mark_triaged",
          "pm:write_spec",
          "pm:mark_ready",
          "qa:write_scenarios",
          "qa-desk:append_scenario",
          "planner:make_plan",
          "planner-desk:write_plan",
          "builder:start_issue",
          "builder-desk:write",
          "builder-desk:review",
          "judge:review_pull_request",
          "judge-desk:run_scenarios",
          "judge-desk:run_final_checks",
          "judge-desk:record_review",
        ]),
      );
    } finally {
      await factory.close();
    }
  });
});
