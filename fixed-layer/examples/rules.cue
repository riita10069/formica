// 固定層の規則の例。固定層を持つ製品のリポジトリの .formica で、人間がこのファイルを書き換え、CI が apply する。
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
	// alice は手元の CLI で、ServiceAccount formica-secretary-alice の token を作って secretary と話す。
	secretary: {
		people: [{github: "alice"}]
		maxSchedules:      30
		maxRequestsPerDay: 10
	}
	// products.json はほかの店舗の取り込みが読み、.github は CI と merge の条件を決めるので、人間が確かめる。
	humanReview: [{repo: "acme/shop", paths: ["products.json", ".github/**"]}]
	// 製品が使う言語と道具の公式の文書だけを読ませる。ブログや掲示板は、書かれた指示に従わせる罠になりやすいので入れない。
	// 誰でも自分の中身を置ける名前 (github.com、raw.githubusercontent.com、*.readthedocs.io、誰でも package を publish できる
	// www.npmjs.com と registry.npmjs.org、どの module の README も見せる pkg.go.dev のような) も入れない。そこに置いたページは
	// 指示の罠になり、path に詰めた中身を持ち主が閲覧の記録から読める。
	web: fetchDomains: [
		"nodejs.org", "developer.mozilla.org", "docs.npmjs.com",
		"docs.aws.amazon.com", "docs.github.com",
		"go.dev", "docs.python.org", "www.typescriptlang.org",
	]
	// モデルごとの一分あたりの token の数と同時の呼び出しの数。Bedrock の Service Quotas の Global cross-region model inference
	// tokens per minute の値のうち、formica に使わせる分を書く。アカウントをほかの仕事と分け合うなら、その分を引く。formica は送る前に
	// max_tokens を含めた見積もりで枠を押さえるので、quota より小さく書くと Bedrock が断らなくても役割が待つ。quota を上げたらここも上げる。
	// Agent の model と smallModel のどちらのモデルもここに書く。書かないモデルは絞らない。
	// sandbox の数は、EKS Auto Mode が Nitro Sandbox の node を出せる数と、作業領域の EBS の費用から決める。
	scaling: {
		models: {
			"global.anthropic.claude-opus-5-5": {tpm: 2000000, concurrency: 50}
			"global.anthropic.claude-haiku-5-5": {tpm: 4000000, concurrency: 100}
		}
		sandboxes:       48
		connectionShare: 0.8
		tpmPerSession:   60000
		headroom:        0.8
	}
	// 乗っ取られて悪意のコードを配った版。builder の lockfile にこの版があれば、確かめが落ちて push しない。
	denylist: packages: ["event-stream@3.3.6", "ua-parser-js@0.7.29"]
	candidateKinds: {
		trustedPerson: ["feature", "fix", "investigation", "ops", "docs", "coordination"]
		system: ["fix", "investigation"]
	}
}
