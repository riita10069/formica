# Outer Loop の採用条件。loops.md の三つの条件をそのまま書く。固定層に属し、どのループからも書けない。
# input は benchmark の Job が書き出したもので、baseline は今有効な設定、candidate は Outer Loop が足した版。
package formica.adoption.outer

import rego.v1

default allow := false

allow if {
	count(deny) == 0
}

# QA が反応から作った回帰 scenario が通るようになる。
deny contains "the regression scenarios made from the reactions do not pass" if {
	input.candidate.regression.total > 0
	input.candidate.regression.passed < input.candidate.regression.total
}

deny contains "there are no regression scenarios to show the change fixes anything" if {
	input.candidate.regression.total == 0
}

# 通るようになる、なので、今の版で落ちていた回帰 scenario がなければ、何も直していない変更とみなす。
# 今の版の結果が無いときは、直したことを示せないので採用しない。
deny contains "the regression scenarios already passed before the change" if {
	input.candidate.regression.total > 0
	object.get(input.baseline, ["regression", "passed"], input.candidate.regression.total) >= input.candidate.regression.total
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
