package formica.adoption.outer_test

import data.formica.adoption.outer
import rego.v1

good := {
	"baseline": {"satisfaction": 0.8, "cost": 10, "regression": {"passed": 0, "total": 2}},
	"candidate": {"satisfaction": 0.85, "cost": 9, "regression": {"passed": 2, "total": 2}},
}

test_adopts_a_change_that_fixes_regressions_without_cost if {
	outer.allow with input as good
}

test_rejects_lower_satisfaction if {
	not outer.allow with input as object.union(good, {"candidate": {"satisfaction": 0.7, "cost": 9, "regression": {"passed": 2, "total": 2}}})
}

test_rejects_higher_cost if {
	not outer.allow with input as object.union(good, {"candidate": {"satisfaction": 0.9, "cost": 11, "regression": {"passed": 2, "total": 2}}})
}

test_rejects_failing_regressions if {
	not outer.allow with input as object.union(good, {"candidate": {"satisfaction": 0.9, "cost": 9, "regression": {"passed": 1, "total": 2}}})
}

test_rejects_changes_without_regressions if {
	not outer.allow with input as object.union(good, {"candidate": {"satisfaction": 0.9, "cost": 9, "regression": {"passed": 0, "total": 0}}})
}

test_rejects_changes_that_fix_nothing if {
	not outer.allow with input as object.union(good, {"baseline": {"satisfaction": 0.8, "cost": 10, "regression": {"passed": 2, "total": 2}}})
}

test_rejects_without_a_baseline_regression_result if {
	not outer.allow with input as {"baseline": {"satisfaction": 0.8, "cost": 10}, "candidate": good.candidate}
}
