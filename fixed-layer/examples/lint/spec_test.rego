package formica.lint.spec_test

import data.formica.lint.spec
import rego.v1

h(level, text, line) := {"type": "heading", "level": level, "text": text, "line": line}

item(text, line) := {"type": "item", "text": text, "line": line, "ordered": false}

good_blocks := [
	{"type": "comment", "text": "<!-- formica:spec -->", "line": 1},
	h(1, "Feature Specification: Search", 2),
	h(2, "Intent", 4),
	h(2, "User Stories", 8),
	h(3, "User Story 1", 10),
	h(2, "Requirements", 14),
	h(3, "Functional Requirements", 16),
	item("FR-001 The CLI searches.", 18),
	item("FR-002 The CLI prints matches.", 19),
	h(2, "Success Criteria", 21),
	item("SC-001 Every match is found.", 23),
	h(2, "Boundaries", 25),
	h(3, "Always", 27),
	h(3, "Ask first", 31),
	h(3, "Never", 35),
]

good_text := concat("\n", [sprintf("line %d", [i]) | some i in numbers.range(1, 37)])

good := {"repo": "acme/shop", "issue": 7, "text": good_text, "blocks": good_blocks, "dependsOn": [], "references": [], "budget": {"maxBuilderRuns": 8, "maxCostUsd": 5}}

with_blocks(blocks) := object.union(good, {"blocks": blocks})

without(name) := [b | some b in good_blocks; b.text != name]

test_a_complete_spec_passes if {
	count(spec.deny) == 0 with input as good
	count(spec.warn) == 0 with input as good
}

test_a_missing_intent_is_denied if {
	spec.deny == {{"rule": "spec/section", "line": 1, "msg": "the spec has no ## Intent section"}} with input as with_blocks(without("Intent"))
}

test_missing_boundaries_are_denied if {
	spec.deny == {{"rule": "spec/section", "line": 1, "msg": "the spec has no ## Boundaries section"}} with input as with_blocks([b | some b in good_blocks; b.line < 25])
}

test_a_missing_never_under_boundaries_is_denied if {
	spec.deny == {{"rule": "spec/section", "line": 25, "msg": "## Boundaries has no ### Never section"}} with input as with_blocks(without("Never"))
}

test_a_subsection_under_another_section_does_not_count if {
	# Ask first が Boundaries の外、Success Criteria の下にある。
	blocks := array.concat([b | some b in good_blocks; b.text != "Ask first"], [h(3, "Ask first", 22)])
	{"rule": "spec/section", "line": 25, "msg": "## Boundaries has no ### Ask first section"} in spec.deny with input as with_blocks(blocks)
}

test_a_missing_functional_requirements_heading_is_denied if {
	{"rule": "spec/section", "line": 14, "msg": "## Requirements has no ### Functional Requirements section"} in spec.deny with input as with_blocks(without("Functional Requirements"))
}

test_depending_on_an_issue_that_does_not_exist_is_denied if {
	text := concat("\n", [good_text, "", "Depends on #3", "Depends on #99"])
	inp := object.union(good, {"text": text, "dependsOn": [3, 99], "references": [{"number": 3, "exists": true}, {"number": 99, "exists": false}]})
	spec.deny == {{"rule": "spec/depends-on", "line": 40, "msg": "depends on #99, which does not exist in acme/shop"}} with input as inp
}

test_a_duplicated_requirement_number_is_denied if {
	blocks := array.concat(good_blocks, [item("FR-001 Again.", 20)])
	spec.deny == {{"rule": "spec/duplicate-id", "line": 20, "msg": "FR-001 is numbered twice; the first is on line 18"}} with input as with_blocks(blocks)
}

test_a_duplicated_criterion_number_is_denied if {
	blocks := array.concat(good_blocks, [item("SC-001 Again.", 24)])
	{"rule": "spec/duplicate-id", "line": 24, "msg": "SC-001 is numbered twice; the first is on line 23"} in spec.deny with input as with_blocks(blocks)
}

test_more_than_25_functional_requirements_warn if {
	many := [item(sprintf("FR-%03d Thing.", [i]), 100 + i) | some i in numbers.range(3, 26)]
	blocks := array.concat(good_blocks, many)
	count(spec.deny) == 0 with input as with_blocks(blocks)
	spec.warn == {{"rule": "spec/too-many-requirements", "line": 126, "msg": "the spec has 26 functional requirements; more than 25 is hard to plan and judge as one issue, so consider splitting it"}} with input as with_blocks(blocks)
}

test_25_functional_requirements_do_not_warn if {
	many := [item(sprintf("FR-%03d Thing.", [i]), 100 + i) | some i in numbers.range(3, 25)]
	count(spec.warn) == 0 with input as with_blocks(array.concat(good_blocks, many))
}
