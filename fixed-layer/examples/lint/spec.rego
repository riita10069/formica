# PM の spec の lint。write_spec が Issue に載せる前に、載せる本文の Markdown を塊に分けて渡す。deny があれば書かずに PM に
# 返し、warn は書いたうえで PM に知らせる。line は本文の行で、1 行目は spec の印のコメント。
#
# input:
#   repo, issue          製品のリポジトリと Issue の番号
#   text                 載せる本文
#   blocks               {type: heading|paragraph|item|code|comment, text, line, level (heading), ordered (item)}
#   dependsOn            PM が渡した依存する Issue の番号
#   references           本文が名指す Issue の {number, exists}。exists は GitHub に聞いた答え
#   budget               {maxBuilderRuns, maxCostUsd}
package formica.lint.spec

import rego.v1

headings := [b | some b in input.blocks; b.type == "heading"]

# 見出しの節の終わり。次の同じか上の階層の見出しの行。無ければ本文の終わり。
section_end(h) := min(ends) if {
	ends := {g.line | some g in headings; g.line > h.line; g.level <= h.level} | {count(split(input.text, "\n")) + 1}
}

top(name) := [h | some h in headings; h.level == 2; h.text == name]

has_sub(parent, name) if {
	some p in top(parent)
	some h in headings
	h.level == 3
	h.text == name
	h.line > p.line
	h.line < section_end(p)
}

# spec の雛形の節。Spec Kit の雛形から Acceptance Scenarios を外したもの。
required_top := ["Intent", "User Stories", "Requirements", "Success Criteria", "Boundaries"]

required_sub := [
	["Requirements", "Functional Requirements"],
	["Boundaries", "Always"],
	["Boundaries", "Ask first"],
	["Boundaries", "Never"],
]

deny contains {"rule": "spec/section", "line": 1, "msg": sprintf("the spec has no ## %s section", [name])} if {
	some name in required_top
	count(top(name)) == 0
}

deny contains {"rule": "spec/section", "line": p.line, "msg": sprintf("## %s has no ### %s section", [pair[0], pair[1]])} if {
	some pair in required_sub
	some p in top(pair[0])
	not has_sub(pair[0], pair[1])
}

lines := split(input.text, "\n")

# Depends on #N の N が、この製品のリポジトリに無い。
deny contains {"rule": "spec/depends-on", "line": i + 1, "msg": sprintf("depends on #%d, which does not exist in %s", [n, input.repo])} if {
	some i, l in lines
	m := regex.find_all_string_submatch_n(`^Depends on #([0-9]+)\s*$`, l, 1)
	n := to_number(m[0][1])
	some r in input.references
	r.number == n
	r.exists == false
}

# FR と SC の番号。write_spec は通し番号を振るので、重なるのは本文を手で組んだときだけ。
numbered := [{"id": m[0][1], "line": b.line} |
	some b in input.blocks
	b.type == "item"
	m := regex.find_all_string_submatch_n(`^((?:FR|SC)-[0-9]+)\b`, b.text, 1)
	count(m) > 0
]

deny contains {"rule": "spec/duplicate-id", "line": later.line, "msg": sprintf("%s is numbered twice; the first is on line %d", [later.id, first.line])} if {
	some first in numbered
	some later in numbered
	first.id == later.id
	first.line == min({x.line | some x in numbered; x.id == first.id})
	first.line < later.line
}

functional := [n | some n in numbered; startswith(n.id, "FR-")]

warn contains {"rule": "spec/too-many-requirements", "line": functional[25].line, "msg": sprintf("the spec has %d functional requirements; more than 25 is hard to plan and judge as one issue, so consider splitting it", [count(functional)])} if {
	count(functional) > 25
}
