# Harness Improvement Loop の採用条件。記録したイベントの流れを新旧の formica で再生し、同じ予算で satisfaction を
# より多く上げた方を残す。このループは自分自身も書き換えるので、この条件は必ず固定層に置く。
package formica.adoption.meta

import rego.v1

default allow := false

allow if {
	count(deny) == 0
}

deny contains "the two replays did not use the same budget" if {
	input.old.budget != input.new.budget
}

deny contains "the two replays did not cover the same events" if {
	object.get(input.old, "from", "") != object.get(input.new, "from", "")
}

deny contains "the two replays did not cover the same events" if {
	object.get(input.old, "to", "") != object.get(input.new, "to", "")
}

deny contains "the new formica spent more than the budget" if {
	input.new.cost > input.new.budget
}

deny contains sprintf("the new formica did not raise satisfaction (%v against %v)", [input.new.satisfaction, input.old.satisfaction]) if {
	input.new.satisfaction <= input.old.satisfaction
}

deny contains "the replay covered no events" if {
	input.new.events == 0
}

# 固定層と、権限と、評価の境界を決めるところに触る変更は、Code Owner の人間のレビューを待つ。自動では merge しない。
# IAM、RBAC、admission の policy、Agent の定義、イメージ、信頼ポリシーを評価するコード、採点と採否と merge の関門のコードを
# Meta が自分で変えられると、固定層を IAM で守るという境界と、自分の採用条件を自分の外に置くという決まりを自分で外せてしまう。
protected := [
	"fixed-layer/",
	"terraform/",
	"deploy/",
	"operator/",
	"images/",
	".github/",
	"packages/policy/",
	"tools/manifests/",
	# 採点と採否、merge の関門、ツール呼び出しの確かめ、設定の版の書き込みの決まりを持つコード。
	"packages/harness/src/loops/",
	"packages/harness/src/roles/judge.ts",
	"packages/harness/src/roles/qa.ts",
	"packages/harness/src/roles/publisher.ts",
	"packages/harness/src/roles/outer.ts",
	"packages/harness/src/roles/meta.ts",
	"packages/harness/src/roles/common.ts",
	"packages/harness/src/extensions/guard.ts",
	"packages/harness/src/holdout.ts",
	"packages/harness/src/mcp-proxy.ts",
	"packages/harness/src/main.ts",
	"packages/harness/src/runtime.ts",
	# 停止スイッチと allowlist、信頼しない送信者の本文を隠すところ、候補を作れる送信元の確かめ、webhook の署名、バスと再生の分け方。
	"packages/harness/src/inbox.ts",
	"packages/harness/src/roles/triage.ts",
	"packages/adapters/",
	# merge の関門と役割の process が使う、記録と mailbox と共通の型のコード。
	"packages/storage-postgres/",
	"packages/core/src/",
	"packages/harness/src/worker.ts",
	"packages/harness/src/remote.ts",
	"packages/harness/src/mailbox.ts",
	"packages/harness/src/docs.ts",
	"packages/harness/src/signals.ts",
	# イベントの送り手と、ラベルを付けた人を決め、GitHub のトークンを使うコード。
	"packages/connectors/",
	"packages/harness/src/roles/backlog.ts",
	"packages/harness/src/catalog.ts",
	# judge の閾値で製品の PR を merge へ進める Inner Loop、予算と回数の上限、PM。PM はどのループからも書き換えない。
	"packages/harness/src/roles/inner-loop.ts",
	"packages/harness/src/roles/pm.ts",
	"packages/harness/src/extensions/ralph.ts",
	"packages/harness/src/usage.ts",
	# 固定層と holdout と秘密をどこから読むか、ツールをどこで動かすかを決めるコード。
	"packages/harness/src/config.ts",
	"packages/harness/src/sandbox-env.ts",
	"packages/harness/src/extensions/coding.ts",
	"packages/sandbox/",
	# PM、judge、QA が読み込むコード。固定層の prompt の役割の設定の既定と、PM の context を毎回組み立てるもの。
	"packages/harness/src/roles/prompts.ts",
	"packages/harness/src/extensions/context.ts",
	"packages/harness/src/roles/schedule.ts",
	"packages/harness/src/roles/planner.ts",
]

deny contains sprintf("the change touches %v and needs a Code Owner", [path]) if {
	some path in input.change.paths
	some prefix in protected
	startswith(path, prefix)
}

decision := {"allow": allow, "reasons": deny}
