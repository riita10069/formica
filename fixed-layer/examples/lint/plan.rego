# planner の plan の lint。planner の作業の session が write_plan で記録する前に評価する。deny があれば記録せずに planner に返し、
# warn は記録したうえで知らせる。line は項目の番号で、1 から数える。
#
# input:
#   repo, issue          製品のリポジトリと Issue の番号
#   items                {index, title, detail}
#   spec                 {digest, blocks}。PM の spec の digest と、spec.rego と同じ形の塊
#   budget               {maxBuilderRuns, maxCostUsd}
package formica.lint.plan

import rego.v1

deny contains {"rule": "plan/empty-title", "line": item.index, "msg": "the item has no title"} if {
	some item in input.items
	trim_space(item.title) == ""
}

deny contains {"rule": "plan/empty-detail", "line": item.index, "msg": sprintf("%q has no detail; say what to change and how to tell it is done", [item.title])} if {
	some item in input.items
	trim_space(item.detail) == ""
}

# builder は一件に少なくとも一回の run を使い、judge に直しを求められればさらに使う。上限の半分を越える plan は直しの余地が無い。
# harness は上限を越える plan を断るので、ここでは止めずに知らせる。
warn contains {"rule": "plan/too-many-items", "line": count(input.items), "msg": sprintf("the plan has %d items but the builder has %d runs; more than %d leaves no runs for the judge's requested changes, so merge items", [count(input.items), input.budget.maxBuilderRuns, half])} if {
	half := floor(input.budget.maxBuilderRuns / 2)
	count(input.items) > half
}

# 項目は spec の仕事を書く。rig の charter や playbook の手順を通すことを項目にすると、その charter がほかの Issue のもので、
# この Issue の作業ではまだ通らないときに、builder は run を使い切る。#4 では、ほかの Issue の機能の charter を
# 「(cli/package.json があるので今は有効な) first-visit charter がすべて通る」と項目にした。
checks_word := `(?i)\b(charters?|playbooks?|playbook steps?)\b`

satisfy_word := `(?i)\b(all pass|pass(es)?|passing|green|satisf(y|ies)|succeed(s)?|now on|turned on|is on because|enabled because)\b`

other_issue(item) if {
	some m in regex.find_all_string_submatch_n(`#([0-9]+)\b`, concat(" ", [item.title, item.detail]), -1)
	to_number(m[1]) != input.issue
}

warn contains {"rule": "plan/foreign-check", "line": item.index, "msg": sprintf("%q tells the builder to satisfy a charter or playbook step; those come from the rig and may belong to another issue, so plan the spec's own work instead", [item.title])} if {
	some item in input.items
	text := concat(" ", [item.title, item.detail])
	regex.match(checks_word, text)
	regex.match(satisfy_word, text)
}

warn contains {"rule": "plan/foreign-check", "line": item.index, "msg": sprintf("%q names a charter or playbook step of another issue", [item.title])} if {
	some item in input.items
	text := concat(" ", [item.title, item.detail])
	regex.match(checks_word, text)
	not regex.match(satisfy_word, text)
	other_issue(item)
}
