import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createModels } from "@earendil-works/pi-ai/models";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";
import { DirectoryObjectStore } from "@formica/adapters";
import { MemoryObjectStore, type FormicaEvent } from "@formica/core";
import { evaluateLocally, pinned, runBenchmark, runReplay, TOOL_CATALOG } from "@formica/harness";
import { loadPolicyFiles, TrustPolicy } from "@formica/policy";
import { createPool, PostgresConfigRegistry } from "@formica/storage-postgres";
import { afterAll, describe, expect, inject, it } from "vitest";
import { exampleRules } from "../packages/core/test/rules.ts";
import { createBrain } from "./brain.ts";

const pool = createPool({ connectionString: inject("pgUrl"), max: 40 });
afterAll(() => pool.end());

async function setup() {
  const files = await loadPolicyFiles();
  const policy = TrustPolicy.load({ policies: files.examplePolicies, schema: files.schema, rules: exampleRules, tools: TOOL_CATALOG });
  const faux = fauxProvider({ provider: `faux-bench-${Math.random()}`, models: [{ id: "brain", contextWindow: 200_000 }] });
  faux.setResponses(Array.from({ length: 400 }, () => createBrain({ calls: [] })));
  const models = createModels();
  models.setProvider(faux.provider);
  const fixed = new DirectoryObjectStore(fileURLToPath(new URL("../fixed-layer/examples/", import.meta.url)));
  return { policy, models, model: { provider: faux.provider.id, modelId: "brain" }, fixed };
}

describe("benchmark and replay on the mocks", () => {
  it("measures satisfaction and cost on the fixed benchmark and checks the regression scenarios on the merged main", async () => {
    const { policy, models, model, fixed } = await setup();
    const schema = `formica_bench_${Date.now()}`;
    const holdout = new MemoryObjectStore();
    // QA が人の閉じた PR から作った回帰 scenario の代わり。置き場は QA が書くのと同じ形にし、Outer と同じく置き場のすべてで比べる。
    await holdout.put("holdout/regression/acme/shop/7/search.feature", (await fixed.get("benchmark/scenarios/search/search.feature"))!);
    await holdout.put("holdout/regression/acme/shop/7/search.steps.json", (await fixed.get("benchmark/scenarios/search/search.steps.json"))!);
    // benchmark の case の無いリポジトリの回帰 scenario は流せないので、数にも入れない。入れると、どの候補も通らなくなる。
    await holdout.put("holdout/regression/acme/elsewhere/3/other.feature", "Feature: Elsewhere\n  Scenario: Something only that repository has\n    Given nothing\n");
    const common = { pool, schema, models, model, rules: () => exampleRules, policy: () => policy, fixed };
    // 流す側は judge と QA を持たず、holdout も読まない。採点する側が同じ schema の上で judge と QA を動かし、点を数える。
    const { report, score } = await evaluateLocally(
      (objects) => runBenchmark({ ...common, objects, configs: pinned(new PostgresConfigRegistry(pool, schema), "builder", undefined) }),
      { ...common, kind: "benchmark", regression: { holdout, prefix: "holdout/regression/" } },
    );
    const result = { satisfaction: score.satisfaction, cost: report.cost, regression: score.regression, works: score.works };
    expect(score.works?.map((w) => w.satisfaction)).toEqual([1]);
    expect(result.satisfaction).toBe(1);
    expect(result.regression).toMatchObject({ passed: 1, total: 1 });
    // scenario ごとの結果を残す。Outer の候補は今の版が流したこの組だけを流し、採用条件は scenario ごとに比べる。
    expect(Object.entries(result.regression.results ?? {}).map(([name, passed]) => [name.split(":")[0], passed])).toEqual([["acme/shop", true]]);
    expect(result.cost).toBeGreaterThanOrEqual(0);
    // 検査の script は、この結果を Inspect AI の task に渡して score にする。
    const out = process.env.FORMICA_BENCHMARK_RESULT;
    if (out !== undefined && out !== "") await writeFile(out, `${JSON.stringify(result)}\n`);
  });

  it("replays an archived issue event on a fresh formica within the budget", async () => {
    const { policy, models, model, fixed } = await setup();
    const issue: FormicaEvent = {
      id: "github:archived-1",
      source: "github",
      type: "github.issues.opened",
      occurredAt: "2026-11-20T00:00:00Z",
      actor: { kind: "person", github: "alice" },
      refs: { repo: "acme/shop", issue: 1 },
    };
    // 範囲より前に立った Issue を人が閉じ、雛形の無いリポジトリに Issue が立つ。mock でし直せない動きは飛ばし、再生は落ちない。
    const earlier: FormicaEvent = { ...issue, id: "github:archived-0", type: "github.issues.closed", refs: { repo: "acme/shop", issue: 7 } };
    const elsewhere: FormicaEvent = { ...issue, id: "github:archived-2", refs: { repo: "acme/unknown", issue: 3 } };
    async function* events() {
      for (const event of [earlier, issue, elsewhere]) yield await Promise.resolve(event);
    }
    const common = { pool, schema: `formica_replay_${Date.now()}`, models, model, rules: () => exampleRules, policy: () => policy, fixed };
    const { report, score } = await evaluateLocally((objects) => runReplay({ ...common, objects, events: events(), budget: 30, eventBodies: new MemoryObjectStore() }), {
      ...common,
      kind: "replay",
      replayed: () => Promise.resolve([earlier, issue, elsewhere]),
    });
    expect(report).toMatchObject({ events: 3, budget: 30 });
    expect(score).toMatchObject({ satisfaction: 1, tasks: 1 });
  });
});
