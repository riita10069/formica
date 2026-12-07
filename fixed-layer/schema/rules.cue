// formica の固定層の規則の schema。人間が固定層を持つ製品のリポジトリの .formica で rules.cue を書き、CI と terraform apply で
// この schema に照らして検証し、JSON に書き出す。harness はその JSON を、どのループからも書けない場所から読む。
package formica

#CandidateKind: "feature" | "fix" | "investigation" | "ops" | "docs" | "coordination"

// GitHub の login と Slack の user ID の、少なくともどちらかで人を指す。
#Person: {
	name:    string & !=""
	github?: string & =~"^[A-Za-z0-9-]+(\\[bot\\])?$"
	slack?:  string & =~"^[UW][A-Z0-9]+$"
} & ({github: string, ...} | {slack: string, ...})

#Budget: {
	// 評価の Job の admission policy が受ける予算の大きさに合わせる。
	maxCostUsd: number & >=0.000001 & <=999999999.999999
	...
}

#Rules: {
	version: string & !=""
	allowlist: {
		// 信頼は人ごとに与え、チャンネルやリポジトリの単位では与えない。
		people: [...#Person]
		repos: [...string & =~"^[\\w.-]+/[\\w.-]+$"]
		channels: [...string & =~"^C[A-Z0-9]+$"]
	}
	budgets: {
		task: #Budget & {
			maxBuilderRuns: int & >=1 & <=100
			maxJudgeRounds: int & >=1 & <=10
		}
		outer:     #Budget
		meta:      #Budget
		benchmark: #Budget
	}
	wip: maxRunningTasks: int & >=1 & <=50
	// alarm は KPI の metric を見る CloudWatch の alarm の名前。状態が変わると PM が起きて計画を見直す。
	kpi: [...{name: string & !="", target: number, unit: string, alarm?: string & !=""}]
	judge: threshold: number & >0 & <=1
	// 障害の扱い。maxIssuesPerDay は triage が一日に立てる障害の Issue の上限。logGroups は triage が Logs Insights で読んでよい
	// log group で、Terraform の observed_log_groups と同じものを書く。
	incidents?: {
		maxIssuesPerDay?: int & >=1 & <=100
		logGroups?: [...string & !=""]
	}
	// CI の結果として数える GitHub App の slug。ほかの App の check suite は、PR を merge へ進めない。
	ci: apps: [string & !="", ...string & !=""]
	schedule: {
		pmMorningHourUtc: int & >=0 & <=23
		progressWeekday:  int & >=0 & <=6
		outerHourUtc:     int & >=0 & <=23
		metaWeekday:      int & >=0 & <=6
	}
	// 停止スイッチ。止めたループは新しい仕事を始めず、ツール呼び出しも拒む。
	stop: {
		all:   bool | *false
		inner: bool | *false
		outer: bool | *false
		meta:  bool | *false
		// secretary は開発のループの外で人と話すので、別に止める。
		secretary: bool | *false
	}
	// secretary と話せる人。github はその人の GitHub の login で、session の名前になる。CLI はその人の ServiceAccount
	// formica-secretary-<小文字の login> の、audience が formica-secretary の token で名乗り、gateway が TokenReview で確かめる。
	// maxSchedules は一人が持てる有効な予定の数。maxRequestsPerDay は、一人が本人の確かめを経て formica に送れる頼みの、
	// 24 時間あたりの数。
	secretary?: {
		people: [...{github: string & =~"^[A-Za-z0-9-]+$"}]
		maxSchedules?:      int & >=1 & <=200
		maxRequestsPerDay?: int & >=1 & <=200
	}
	// 人間の Code Owner の承認が要るパス。judge はここに触る PR を確かめても approve せず、人間に回す。
	// 製品のリポジトリの CODEOWNERS にも同じパスを書き、ruleset で Code Owner のレビューを求める。パスは CODEOWNERS と同じ
	// 書き方で読む。先頭の / は根に固定し、末尾の / はその下のすべてに当て、途中に / の無いパスはどの深さにも当てる。
	humanReview?: [...{
		repo: string & =~"^[\\w.-]+/[\\w.-]+$"
		paths: [string & !="", ...string & !=""]
	}]
	// エージェントが web_fetch で読んでよいサイトの名前。*.example.com は下の名前すべてに当たる。書かなければ web_fetch は使えない。
	web?: fetchDomains: [...string & =~"^(\\*\\.)?[a-z0-9-]+(\\.[a-z0-9-]+)+$"]
	// スケールの上限。役割の Pod は仕事の量に合わせて増やすが、Bedrock の TPM の quota、sandbox の数、Aurora の接続を越えては増やさない。
	scaling?: {
		models: [string]: {tpm: int & >0, concurrency: int & >=1}
		sandboxes:       int & >=0
		connectionShare: number & >0 & <=1
		tpmPerSession:   int & >0
		headroom:        number & >0 & <=1
		// モデルの TPM と同時の数のうち、評価の Job に分ける割合。本番は残りを使う。省けば 0.25。
		evaluationShare?: number & >0 & <1
		// 本番の分のうち builder に分ける割合。モデルの上限と重い sandbox の数に効く。省けば 0.5。
		builderShare?: number & >0 & <1
	}
	// ファクトリーのどこでも使わせないもの。供給網の事故が知られたら、人間がここに書くだけで、イメージの書き出し、skill の読み込み、
	// MCP のサーバーの起動、builder の確かめのすべてが次から断る。イメージは digest、skill は SKILL.md の sha256、MCP は Agent の
	// YAML のサーバーの名前、package は lockfile に書かれる name@version で書く。
	denylist?: {
		images?: [...string & =~"^sha256:[0-9a-f]{64}$"]
		skills?: [...string & =~"^[0-9a-f]{64}$"]
		mcpServers?: [...string & =~"^[a-z][a-z0-9-]*$"]
		packages?: [...string & =~"^@?[^@\\s]+@[^@\\s]+$"]
	}
	candidateKinds: {
		trustedPerson: [...#CandidateKind]
		system: [...#CandidateKind]
	}
}

rules: #Rules
