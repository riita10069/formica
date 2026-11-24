import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from svgkit import Svg, tw  # noqa: E402

W, H = 1680, 1060
s = Svg(W, H)
INK, SUB, GREY = "#0F172A", "#475569", "#64748B"

s.text(48, 60, "formica", 32, 800, INK)
s.text(48 + tw("formica", 32) + 14, 60, "3つのループと固定層", 22, 500, SUB)
s.text(48, 90, "ループは書き換える対象で分かれる。採点する側はどのループからも書き換えられない", 14.5, 400, GREY)

# ---------------------------------------------------------------- fixed layer
s.rect(40, 112, 1600, 104, "#0F172A", "#0F172A", rx=16, sw=0)
s.text(64, 150, "固定層", 21, 800, "#FFFFFF")
s.lines(64, 176, ["どのループの IAM role からも書けない", "人間が Git に書いて apply する"], 12, 18, "#CBD5E1")
chips = [("vision", "目的、やらないこと、KPI"), ("規則", "信頼ポリシー、予算、WIP"), ("採用条件", "各ループの合否"),
         ("評価する側", "QA と judge の prompt"), ("rig", "setup、launch、probe"), ("ベンチマーク", "spec と scenario")]
cx, cw = 330, 210
for t, d in chips:
    s.rect(cx, 130, cw, 68, "#1E293B", "#334155", rx=10)
    s.text(cx + cw / 2, 158, t, 14.5, 700, "#F8FAFC", "middle")
    s.text(cx + cw / 2, 182, d, 12, 600, "#FBBF24", "middle")
    cx += cw + 8

s.arrow([(560, 216), (560, 256)], "#334155", dash="5 4")
s.label(560, 242, "採点と予算だけを借りる", 11.5, "#334155", "#F8FAFC")


def band(x, y, w, h, name, cadence, rows, fill, stroke, col, sub):
    s.rect(x, y, w, h, fill, stroke, rx=18, sw=2)
    s.text(x + 24, y + 36, name, 19, 800, col)
    px = x + 24 + tw(name, 19) * 1.12 + 12
    s.rect(px, y + 18, tw(cadence, 12) + 20, 24, "#FFFFFF", stroke, rx=12, sw=1.2)
    s.text(px + 10, y + 35, cadence, 12, 700, col)
    for i, (k, v) in enumerate(rows):
        yy = y + 66 + i * 24
        s.text(x + 24, yy, k, 12.5, 700, col)
        s.text(x + 136, yy, v, 13, 400, sub)


TEAL = ("#F0FDFA", "#2DD4BF", "#115E59", "#134E4A")
VIOL = ("#F5F3FF", "#A78BFA", "#5B21B6", "#3B0764")
BLUE = ("#EFF6FF", "#60A5FA", "#1E3A8A", "#1E3A8A")

band(40, 262, 1060, 776, "Harness Improvement Loop", "週", [
    ("読むもの", "Outer が入れた変更の履歴と、そのあとの Inner の推移"),
    ("書き換えるもの", "formica のコード。Outer Loop の手順と、このループ自身も含む"),
    ("採用条件", "記録したイベントの流れを新旧の formica で再生し、同じ予算で satisfaction を多く上げた方"),
    ("反映", "formica に PR を出して自動 merge し、rolling update。戻すときは git revert"),
], *TEAL)
band(72, 434, 996, 580, "Outer Loop", "日", [
    ("読むもの", "閉じた PR のレビュー、Slack の反応、revert と reopen、merge 後の Sentry と alarm"),
    ("書き換えるもの", "planner と builder の prompt、skill、tool 設定。どれもデータ"),
    ("採用条件", "QA の回帰 scenario が通り、ベンチマークで satisfaction が下がらず、コストが増えない"),
    ("反映", "Pi Durable の registry を差し替える。再起動しない。戻すときは前の版へ"),
    ("やり直し", "閉じた PR の Issue は、改善した harness で Inner Loop が最初から実装し直す"),
], *VIOL)
band(104, 622, 932, 368, "Inner Loop", "分から時間", [
    ("書き換えるもの", "製品のコード"),
], *BLUE)

# inner flow
y0 = 706
nodes = [("PM の spec", 128, 128, "#FFFFFF", "#A5B4FC", "#312E81"),
         ("planner", 284, 132, "#FFFFFF", "#93C5FD", "#1E3A8A"),
         ("builder", 444, 132, "#FFFFFF", "#93C5FD", "#1E3A8A"),
         ("sandbox", 604, 132, "#FFF1F2", "#FB7185", "#881337"),
         ("judge", 764, 120, "#FFFFFF", "#93C5FD", "#1E3A8A"),
         ("merge", 912, 100, "#ECFDF5", "#6EE7B7", "#065F46")]
for t, x, w, f, st, c in nodes:
    s.card(x, y0, w, 52, t, [], f, st, c, c, 15, center=True)
pairs = [(256, 282), (416, 442), (764 - 2, 764)]
s.arrow([(256, 732), (282, 732)], "#2563EB")
s.arrow([(416, 732), (442, 732)], "#2563EB")
s.arrow([(576, 724), (602, 724)], "#E11D48")
s.arrow([(604, 740), (578, 740)], "#E11D48")
s.arrow([(736, 732), (762, 732)], "#2563EB")
s.arrow([(884, 732), (910, 732)], "#16A34A")
s.arrow([(824, 758), (824, 790), (510, 790), (510, 760)], "#94A3B8", sw=1.8)
s.label(667, 795, "講評だけ返す。scenario の文面は渡さない", 11.5, GREY, "#EFF6FF")

# ralph strip inside inner
s.rect(128, 826, 884, 140, "#FFFFFF", "#BFDBFE", rx=12)
s.text(148, 852, "止まらない仕組み  Ralph の考え方を Pi Durable の hook で実装する", 13, 800, "#1D4ED8")
s.lines(148, 880, [
    "plan の document から一件ずつ取り、新しい context と handoff の覚え書きで run を始める",
    "終わったと答えても onYield の hook がテストと plan の残りを確かめ、残っていれば続けさせる",
    "afterRun の hook がテストを流し、通れば commit して tag を打つ。止めるのは judge の satisfaction",
    "止める条件は task の予算と回数の上限だけ。進まなければ PM が plan を作り直す",
], 12.5, 22, SUB)

# ---------------------------------------------------------------- right column
X = 1128
s.rect(X, 262, 512, 330, "#FFFFFF", "#C4B5FD", rx=14, sw=1.6)
s.text(X + 22, 296, "Outer Loop が読む反応", 16, 800, "#5B21B6")
reacts = ["Slack での指摘、formica の返信への反応", "レビューコメントを付けて閉じた PR", "revert された PR、reopen された Issue",
          "merge 後に増えた Sentry のエラーと alarm", "Inner の session ログ"]
for i, r in enumerate(reacts):
    s.rect(X + 22, 314 + i * 44, 468, 34, "#F5F3FF", "#DDD6FE", rx=8, sw=1.2)
    s.text(X + 38, 336 + i * 44, r, 13, 500, "#3B0764")
s.text(X + 22, 556, "文章を読むのは信頼する送信者の分だけ。ほかは件数だけ", 12.5, 700, "#6D28D9")
s.text(X + 22, 577, "反応の文章は prompt にそのまま貼らず、仮説に直してから変える", 12, 400, SUB)
s.arrow([(X, 470), (1070, 470)], "#7C3AED", sw=2.2)

s.rect(X, 612, 512, 150, "#FEFCE8", "#FDE047", rx=14, sw=1.6)
s.text(X + 22, 646, "QA  固定層", 16, 800, "#713F12")
s.lines(X + 22, 676, ["反応を回帰 scenario にして holdout に足す", "足すだけで、消すことも直すこともしない",
                      "judge の見落としが見つかるたびに、評価は厳しくなる方向にだけ動く"], 12.5, 22, "#713F12")
s.arrow([(X + 256, 592), (X + 256, 610)], "#CA8A04")

s.rect(X, 782, 512, 256, "#0F172A", "#0F172A", rx=14, sw=0)
s.text(X + 22, 816, "なぜ固定層を外に置くか", 16, 800, "#FFFFFF")
s.lines(X + 22, 848, [
    "ループが judge や scenario や採用条件を書き換えられると、",
    "satisfaction を上げるいちばん安い方法は採点を甘くすること",
    "になる。Harness Improvement Loop は自分自身も書き換える",
    "ので、自分の採用条件だけは自分の外に置く。",
    "",
    "境界は prompt ではなく IAM で守る。固定層に書けるのは",
    "Terraform の apply の role だけで、どのループの role も",
    "それを assume できない。",
], 12.5, 21, "#CBD5E1")

svg, page = s.html()
Path(sys.argv[1]).write_text(page)
