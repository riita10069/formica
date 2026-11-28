# Outer Loop の採用条件。loops.md の三つの条件をそのまま書く。固定層に属し、どのループからも書けない。
# input は benchmark の Job が書き出したもので、baseline は今有効な設定、candidate は Outer Loop が足した版。
package formica.adoption.outer

import rego.v1

default allow := false

allow if {
	count(deny) == 0
}

# QA が反応から作った回帰 scenario が通るようになる。比べるのは scenario ごとで、新旧は同じ組を流す。候補は今の版が
# 流した組だけを流すので、組が違えば比べられない。
deny contains "there are no regression scenarios to show the change fixes anything" if {
	input.candidate.regression.total == 0
}

deny contains "the two benchmarks ran different regression scenarios" if {
	input.candidate.regression.total > 0
	object.get(input.baseline, ["regression", "total"], -1) != input.candidate.regression.total
}

# 今の版で通っていた scenario を、新しい版が落とせば採用しない。
deny contains sprintf("the regression scenario %v passed before the change and fails after it", [name]) if {
	some name, passed in object.get(input.baseline, ["regression", "results"], {})
	passed == true
	object.get(input.candidate, ["regression", "results", name], false) != true
}

# 今の版で落ちていた scenario を、少なくとも一つ通すようにする。何も通すようにしない変更は、何も直していないとみなす。
# 今の版の結果が無いときは、直したことを示せないので採用しない。どうしても通らない scenario があっても、ほかの scenario
# を直す変更は採れる。
deny contains "the change makes no regression scenario pass that failed before" if {
	input.candidate.regression.total > 0
	count(fixed) == 0
}

fixed contains name if {
	some name, passed in object.get(input.candidate, ["regression", "results"], {})
	passed == true
	object.get(input.baseline, ["regression", "results", name], true) != true
}

# 固定のベンチマークで satisfaction が下がらない。
deny contains sprintf("satisfaction fell from %v to %v", [input.baseline.satisfaction, input.candidate.satisfaction]) if {
	input.candidate.satisfaction < input.baseline.satisfaction
}

# コストが増えない。
deny contains sprintf("cost rose from %v to %v", [input.baseline.cost, input.candidate.cost]) if {
	input.candidate.cost > input.baseline.cost
}

decision := {"allow": allow, "reasons": deny}
