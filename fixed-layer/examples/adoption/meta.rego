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

deny contains "the new formica spent more than the budget" if {
	input.new.cost > input.new.budget
}

deny contains sprintf("the new formica did not raise satisfaction (%v against %v)", [input.new.satisfaction, input.old.satisfaction]) if {
	input.new.satisfaction <= input.old.satisfaction
}

# PR の CI が通っていなければ採らない。agents.md のとおり、merge は CI を待ってからにする。
deny contains sprintf("the pull request's CI did not pass (%v)", [object.get(input.change, "ci", "missing")]) if {
	object.get(input.change, "ci", "missing") != "success"
}

deny contains "the replay covered no events" if {
	input.new.events == 0
}

# 固定層と、権限と、評価の境界を決めるところに触る変更は、Code Owner の人間のレビューを待つ。自動では merge しない。
# IAM、RBAC、admission の policy、Agent の定義、イメージ、信頼ポリシーを評価するコードを Meta が自分で変えられると、
# 固定層を IAM で守るという境界を自分で外せてしまう。
protected := [
	"fixed-layer/",
	"terraform/",
	"deploy/",
	"operator/",
	"images/",
	".github/",
	"packages/policy/",
	"tools/manifests/",
]

deny contains sprintf("the change touches %v and needs a Code Owner", [path]) if {
	some path in input.change.paths
	some prefix in protected
	startswith(path, prefix)
}

decision := {"allow": allow, "reasons": deny}
