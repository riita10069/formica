package formica.adoption.meta_test

import data.formica.adoption.meta
import rego.v1

good := {
	"old": {"satisfaction": 0.6, "cost": 40, "budget": 50, "events": 120, "from": "f", "to": "t"},
	"new": {"satisfaction": 0.7, "cost": 45, "budget": 50, "events": 120, "from": "f", "to": "t"},
	"change": {"paths": ["packages/harness/src/roles/builder.ts"]},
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
	not meta.allow with input as object.union(good, {"new": {"satisfaction": 0.9, "cost": 70, "budget": 50, "events": 120}})
}

test_tolerates_what_was_running_when_the_budget_ran_out if {
	meta.allow with input as object.union(good, {"new": {"satisfaction": 0.9, "cost": 55, "budget": 50, "events": 120, "from": "f", "to": "t"}})
}

test_rejects_a_comparison_where_the_current_formica_overspent if {
	not meta.allow with input as object.union(good, {"old": {"satisfaction": 0.6, "cost": 70, "budget": 50, "events": 120, "from": "f", "to": "t"}})
}

test_leaves_fixed_layer_schema_changes_to_humans if {
	not meta.allow with input as object.union(good, {"change": {"paths": ["fixed-layer/schema/formica.cedarschema"]}})
}

test_leaves_permissions_and_evaluation_boundaries_to_humans if {
	every path in ["terraform/iam.tf", "deploy/jobs/evaluation.yaml", "operator/internal/controller/agent_controller.go", "images/harness/Dockerfile", ".github/CODEOWNERS", "packages/policy/src/cedar.ts", "tools/manifests/render.mjs", "packages/harness/src/roles/publisher.ts", "packages/harness/src/extensions/guard.ts", "packages/harness/src/loops/scorer.ts", "packages/core/src/configs.ts", "packages/core/src/fixed-layer.ts", "packages/storage-postgres/src/stores.ts", "packages/harness/src/worker.ts", "packages/harness/src/inbox.ts", "packages/connectors/src/signature.ts", "packages/connectors/src/github.ts", "packages/harness/src/roles/backlog.ts", "packages/harness/src/catalog.ts", "packages/adapters/src/eventbridge-sqs.ts"] {
		not meta.allow with input as object.union(good, {"change": {"paths": [path]}})
	}
}

test_rejects_different_ranges if {
	not meta.allow with input as object.union(good, {"new": {"from": "other"}})
}

test_leaves_new_files_and_unlisted_paths_to_humans if {
	every path in ["packages/harness/src/phases.ts", "packages/harness/src/checks.ts", "packages/mocks/src/github.ts", "packages/harness/src/extensions/new-tool.ts", "docs/loops.md", "pnpm-lock.yaml"] {
		not meta.allow with input as object.union(good, {"change": {"paths": [path]}})
	}
}

test_merges_changes_to_the_builder_on_its_own if {
	meta.allow with input as object.union(good, {"change": {"paths": ["packages/harness/src/roles/builder.ts", "packages/harness/src/extensions/review.ts"]}})
}
