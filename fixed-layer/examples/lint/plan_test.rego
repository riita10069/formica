package formica.lint.plan_test

import data.formica.lint.plan
import rego.v1

item(i, title, detail) := {"index": i, "title": title, "detail": detail}

good := {
	"repo": "acme/shop",
	"issue": 4,
	"items": [
		item(1, "Add a search command", "Add `search <query>` to cli.js printing matching product names."),
		item(2, "Ignore letter case", "Match the query without regard to case and cover it with a unit test."),
	],
	"spec": {"digest": "0123456789abcdef", "blocks": []},
	"budget": {"maxBuilderRuns": 8, "maxCostUsd": 5},
}

with_items(items) := object.union(good, {"items": items})

test_a_good_plan_passes if {
	count(plan.deny) == 0 with input as good
	count(plan.warn) == 0 with input as good
}

test_an_empty_title_is_denied if {
	plan.deny == {{"rule": "plan/empty-title", "line": 2, "msg": "the item has no title"}} with input as with_items([good.items[0], item(2, "  ", "Do it.")])
}

test_an_empty_detail_is_denied if {
	plan.deny == {{"rule": "plan/empty-detail", "line": 1, "msg": "\"Add a search command\" has no detail; say what to change and how to tell it is done"}} with input as with_items([item(1, "Add a search command", ""), good.items[1]])
}

test_more_items_than_half_the_runs_warn if {
	items := [item(i, sprintf("Step %d", [i]), "Change one thing.") | some i in numbers.range(1, 5)]
	count(plan.deny) == 0 with input as with_items(items)
	plan.warn == {{"rule": "plan/too-many-items", "line": 5, "msg": "the plan has 5 items but the builder has 8 runs; more than 4 leaves no runs for the judge's requested changes, so merge items"}} with input as with_items(items)
}

test_half_the_runs_do_not_warn if {
	items := [item(i, sprintf("Step %d", [i]), "Change one thing.") | some i in numbers.range(1, 4)]
	count(plan.warn) == 0 with input as with_items(items)
}

# #4 の plan の項目 11 の文。
test_an_item_that_asks_for_another_issues_charter_warns if {
	foreign := item(3, "Run every check", "Make the unit tests, the integration tests and the first-visit charter (now on because cli/package.json exists) all pass.")
	plan.warn == {{"rule": "plan/foreign-check", "line": 3, "msg": "\"Run every check\" tells the builder to satisfy a charter or playbook step; those come from the rig and may belong to another issue, so plan the spec's own work instead"}} with input as with_items(array.concat(good.items, [foreign]))
}

test_an_item_that_names_a_playbook_step_of_another_issue_warns if {
	foreign := item(3, "Prepare the checkout playbook step from #9", "Seed the cart data it reads.")
	plan.warn == {{"rule": "plan/foreign-check", "line": 3, "msg": "\"Prepare the checkout playbook step from #9\" names a charter or playbook step of another issue"}} with input as with_items(array.concat(good.items, [foreign]))
}

test_an_item_that_only_mentions_tests_does_not_warn if {
	count(plan.warn) == 0 with input as with_items(array.concat(good.items, [item(3, "Make the unit tests pass", "Fix the failing search test in #4.")]))
}
