package formica.adoption.meta_test

import data.formica.adoption.meta
import rego.v1

good := {
	"old": {"satisfaction": 0.6, "cost": 40, "budget": 50, "events": 120},
	"new": {"satisfaction": 0.7, "cost": 45, "budget": 50, "events": 120},
	"change": {"paths": ["packages/harness/src/roles/builder.ts"], "ci": "success"},
}

test_adopts_more_satisfaction_on_the_same_budget if {
	meta.allow with input as good
}

test_rejects_equal_satisfaction if {
	not meta.allow with input as object.union(good, {"new": {"satisfaction": 0.6, "cost": 45, "budget": 50, "events": 120}})
}

test_rejects_different_budgets if {
	not meta.allow with input as object.union(good, {"new": {"satisfaction": 0.9, "cost": 45, "budget": 80, "events": 120}})
}

test_rejects_over_budget if {
	not meta.allow with input as object.union(good, {"new": {"satisfaction": 0.9, "cost": 55, "budget": 50, "events": 120}})
}

test_leaves_fixed_layer_schema_changes_to_humans if {
	not meta.allow with input as object.union(good, {"change": {"paths": ["fixed-layer/schema/formica.cedarschema"], "ci": "success"}})
}

test_leaves_permissions_and_evaluation_boundaries_to_humans if {
	every path in ["terraform/iam.tf", "deploy/jobs/evaluation.yaml", "operator/internal/controller/agent_controller.go", "images/harness/Dockerfile", ".github/CODEOWNERS", "packages/policy/src/cedar.ts", "tools/manifests/render.mjs"] {
		not meta.allow with input as object.union(good, {"change": {"paths": [path], "ci": "success"}})
	}
}

test_rejects_changes_whose_ci_failed if {
	not meta.allow with input as object.union(good, {"change": {"paths": ["packages/harness/src/roles/builder.ts"], "ci": "failure"}})
}

test_rejects_changes_without_a_ci_result if {
	not meta.allow with input as {"old": good.old, "new": good.new, "change": {"paths": ["packages/a.ts"]}}
}
