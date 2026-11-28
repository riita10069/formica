package formica.adoption.outer_test

import data.formica.adoption.outer
import rego.v1

good := {
	"baseline": {"satisfaction": 0.8, "cost": 10, "regression": {"passed": 0, "total": 2, "results": {"acme/shop:a": false, "acme/shop:b": false}}},
	"candidate": {"satisfaction": 0.85, "cost": 9, "regression": {"passed": 2, "total": 2, "results": {"acme/shop:a": true, "acme/shop:b": true}}},
}

regression(passed, results) := {"passed": passed, "total": count(results), "results": results}

test_adopts_a_change_that_fixes_regressions_without_cost if {
	outer.allow with input as good
}

test_rejects_lower_satisfaction if {
	not outer.allow with input as object.union(good, {"candidate": {"satisfaction": 0.7, "cost": 9, "regression": good.candidate.regression}})
}

test_rejects_higher_cost if {
	not outer.allow with input as object.union(good, {"candidate": {"satisfaction": 0.9, "cost": 11, "regression": good.candidate.regression}})
}

# 今の版で落ちていた scenario を一つでも通し、通っていたものを落とさなければ採る。どうしても通らない scenario があっても止まらない。
test_adopts_a_change_that_fixes_some_regressions if {
	outer.allow with input as object.union(good, {"candidate": {"satisfaction": 0.9, "cost": 9, "regression": regression(1, {"acme/shop:a": true, "acme/shop:b": false})}})
}

test_rejects_a_change_that_breaks_a_regression_that_passed if {
	baseline := {"satisfaction": 0.8, "cost": 10, "regression": regression(1, {"acme/shop:a": true, "acme/shop:b": false})}
	not outer.allow with input as {"baseline": baseline, "candidate": {"satisfaction": 0.9, "cost": 9, "regression": regression(1, {"acme/shop:a": false, "acme/shop:b": true})}}
}

test_rejects_changes_without_regressions if {
	not outer.allow with input as object.union(good, {"candidate": {"satisfaction": 0.9, "cost": 9, "regression": {"passed": 0, "total": 0, "results": {}}}})
}

test_rejects_changes_that_fix_nothing if {
	not outer.allow with input as object.union(good, {"baseline": {"satisfaction": 0.8, "cost": 10, "regression": regression(2, {"acme/shop:a": true, "acme/shop:b": true})}})
}

# 新旧が別々の組を流したら比べない。QA が二つの評価の間に scenario を足すと、組が変わる。
test_rejects_benchmarks_that_ran_different_regressions if {
	candidate := {"satisfaction": 0.9, "cost": 9, "regression": regression(3, {"acme/shop:a": true, "acme/shop:b": true, "acme/shop:c": true})}
	not outer.allow with input as object.union(good, {"candidate": candidate})
}

test_rejects_without_a_baseline_regression_result if {
	not outer.allow with input as {"baseline": {"satisfaction": 0.8, "cost": 10}, "candidate": good.candidate}
}

test_rejects_counts_without_results if {
	not outer.allow with input as {"baseline": {"satisfaction": 0.8, "cost": 10, "regression": {"passed": 0, "total": 2}}, "candidate": {"satisfaction": 0.9, "cost": 9, "regression": {"passed": 2, "total": 2}}}
}
