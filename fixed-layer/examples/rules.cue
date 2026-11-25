// 固定層の規則の例。instance のリポジトリでは、人間がこのファイルを書き換えて apply する。
package formica

rules: {
	version: "2026-11-24"
	allowlist: {
		people: [{name: "alice", github: "alice", slack: "U0ALICE"}]
		repos: ["acme/shop", "acme/formica"]
		channels: ["C0DEV"]
	}
	budgets: {
		task: {maxCostUsd: 5, maxBuilderRuns: 8, maxJudgeRounds: 3}
		outer: maxCostUsd:     20
		meta: maxCostUsd:      50
		benchmark: maxCostUsd: 30
	}
	wip: maxRunningTasks: 2
	kpi: [{name: "weekly_active_users", target: 1000, unit: "users", alarm: "shop-weekly-active-users-below-target"}]
	judge: threshold: 0.9
	ci: apps: ["github-actions"]
	schedule: {pmMorningHourUtc: 0, progressWeekday: 5, outerHourUtc: 18, metaWeekday: 6}
	stop: {}
	// products.json はほかの店舗の取り込みが読み、.github は CI と merge の条件を決めるので、人間が確かめる。
	humanReview: [{repo: "acme/shop", paths: ["products.json", ".github/**"]}]
	candidateKinds: {
		trustedPerson: ["feature", "fix", "investigation", "ops", "docs", "coordination"]
		system: ["fix", "investigation"]
	}
}
