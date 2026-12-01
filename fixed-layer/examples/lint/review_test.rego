package formica.lint.review_test

import data.formica.lint.review
import rego.v1

cited := {"file": "ui/package.json", "line": 3, "rule": "constitution 9", "quote": "\"license\": \"GPL-3.0\""}

test_upheld_without_citations_passes if {
	count(review.deny) == 0 with input as {"tenets": "upheld", "violations": [], "dropped": 0}
	count(review.warn) == 0 with input as {"tenets": "upheld", "violations": [], "dropped": 0}
}

test_a_validated_citation_blocks if {
	review.deny == {{"rule": "review/tenet-violation", "line": 3, "msg": "ui/package.json:3 breaks constitution 9"}} with input as {"tenets": "broken", "violations": [cited], "dropped": 0}
}

test_a_validated_citation_blocks_even_when_the_judge_said_upheld if {
	count(review.deny) == 1 with input as {"tenets": "upheld", "violations": [cited], "dropped": 0}
}

test_broken_without_a_validated_citation_only_warns if {
	count(review.deny) == 0 with input as {"tenets": "broken", "violations": [], "dropped": 2}
	review.warn == {{"rule": "review/uncited", "line": 0, "msg": "the judge flagged a possible tenet concern without a citation"}} with input as {"tenets": "broken", "violations": [], "dropped": 2}
}
