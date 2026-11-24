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

deny contains "the replay covered no events" if {
	input.new.events == 0
}

# 固定層の schema に触る変更は、Code Owner の人間のレビューを待つ。自動では merge しない。
deny contains "the change touches the fixed layer schema and needs a Code Owner" if {
	some path in input.change.paths
	startswith(path, "fixed-layer/schema/")
}

decision := {"allow": allow, "reasons": deny}
