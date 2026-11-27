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

# 再生は予算を使い切ったところで止めるので、止めるまでに走っていた分だけ予算を少し越える。止まらずに大きく越えたなら、
# 同じ予算で比べたことにならないので、新旧のどちらでも採らない。
overrun := 1.25

deny contains "the new formica spent more than the budget" if {
	input.new.cost > input.new.budget * overrun
}

deny contains "the current formica spent more than the budget, so the two were not compared on the same budget" if {
	input.old.cost > input.old.budget * overrun
}

deny contains sprintf("the new formica did not raise satisfaction (%v against %v)", [input.new.satisfaction, input.old.satisfaction]) if {
	input.new.satisfaction <= input.old.satisfaction
}

deny contains "the replay covered no events" if {
	input.new.events == 0
}

# 自動で merge してよいのは、ここに挙げた path だけ。ほかの path に触る変更は採らず、formica/scorer は failure になる。
# そうした PR は docs/fixed-layer.md のとおり、Code Owner のレビューのあとで人間の admin が ruleset の bypass で merge する。
# 守る範囲を一覧にすると、新しいファイルや、固定層の境界を持つ process が読み込むモジュールが一覧から漏れたときに、
# Meta が自分の採用条件や merge の関門を外せてしまう。だから逆に、自動で直してよい範囲を一覧にする。どれも builder の
# process でだけ読み込まれ、ほかの役割の GitHub App のトークンを持つ process や、採点と採否の境界を持つ process では動かない。
automatic := [
	"packages/harness/src/roles/builder.ts",
	"packages/harness/src/extensions/memory.ts",
	"packages/harness/src/extensions/lsp.ts",
	"packages/harness/src/extensions/lsp-client.ts",
]

deny contains sprintf("the change touches %v and needs a Code Owner", [path]) if {
	some path in input.change.paths
	not automatic_path(path)
}

automatic_path(path) if {
	some allowed in automatic
	path == allowed
}

decision := {"allow": allow, "reasons": deny}
