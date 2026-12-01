# judge の tenets と constitution の判定の関門。judge の record_review が、指摘ごとの file と line と quote を作業ツリーで確かめた
# あとに評価する。deny があれば approve しない。warn は講評に止めない行として書く。line は指摘の行で、関門の全体にかかるものは 0。
#
# input:
#   tenets               judge の判定。"upheld" か "broken"
#   violations           確かめられた指摘の {file, line, rule, quote}。rule は "constitution N"、"product tenets"、"formica tenets"
#   dropped              確かめられずに落とした指摘の数
#
# この決まりを置かなければ、harness は同じ決まりの組み込みの既定で判断する。
package formica.lint.review

import rego.v1

# 確かめられた指摘が一つでもあれば止める。指摘はどのファイルのどの行がどの決まりを破るかを示し、builder はその行を直せる。
deny contains {"rule": "review/tenet-violation", "line": v.line, "msg": sprintf("%s:%d breaks %s", [v.file, v.line, v.rule])} if {
	some v in input.violations
}

# 引用の無い broken は止めない。判定の記録には残し、builder への講評には、確かめられなかったことだけを書く。
warn contains {"rule": "review/uncited", "line": 0, "msg": "the judge flagged a possible tenet concern without a citation"} if {
	input.tenets == "broken"
	count(input.violations) == 0
}
