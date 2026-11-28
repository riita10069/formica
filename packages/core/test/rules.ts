import type { FixedLayerRules } from "../src/index.ts";

/** テストに使う固定層の規則。fixed-layer/examples の rules.cue を書き出したものと同じ形にする。 */
export const exampleRules: FixedLayerRules = {
  version: "test",
  allowlist: {
    people: [{ name: "alice", github: "alice", slack: "U0ALICE" }],
    repos: ["acme/shop"],
    channels: ["C0DEV"],
  },
  budgets: {
    task: { maxCostUsd: 5, maxBuilderRuns: 8, maxJudgeRounds: 3 },
    outer: { maxCostUsd: 20 },
    meta: { maxCostUsd: 50 },
    benchmark: { maxCostUsd: 30 },
  },
  wip: { maxRunningTasks: 2 },
  kpi: [{ name: "weekly_active_users", target: 1000, unit: "users", alarm: "shop-weekly-active-users-below-target" }],
  judge: { threshold: 0.9 },
  ci: { apps: ["github-actions"] },
  schedule: { pmMorningHourUtc: 0, progressWeekday: 5, outerHourUtc: 18, metaWeekday: 6 },
  stop: { all: false, inner: false, outer: false, meta: false },
  candidateKinds: {
    trustedPerson: ["feature", "fix", "investigation", "ops", "docs", "coordination"],
    system: ["fix", "investigation"],
  },
};
