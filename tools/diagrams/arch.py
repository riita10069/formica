import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from svgkit import Svg, tw  # noqa: E402

W, H = 1920, 1580
s = Svg(W, H)

INK, SUB, GREY = "#0F172A", "#475569", "#64748B"
BLUE, ORANGE, RED, GREEN, VIOLET = "#2563EB", "#EA580C", "#DC2626", "#059669", "#7C3AED"

# ---------------------------------------------------------------- title
s.text(40, 54, "formica", 32, 800, INK)
s.text(40 + tw("formica", 32) + 14, 54, "詳細アーキテクチャ", 22, 500, SUB)
s.text(40, 84, "役割どうしは直接話さない。依頼も返事も GitHub と Slack の上の合図で渡し、重い作業は役割ごとの作業の session と sandbox で行う",
       14.5, 400, GREY)

# ---------------------------------------------------------------- fixed layer
s.rect(40, 104, 1840, 108, "#0F172A", "#0F172A", rx=16, sw=0)
s.icon(60, 122, "terraform", 30)
s.text(100, 143, "固定層", 20, 800, "#FFFFFF")
s.lines(62, 170, ["人間だけが書く、製品のリポジトリの .formica", "CI が確かめ、apply role が S3 に置く。ループは読むだけ"], 11.5, 17, "#CBD5E1")
chips = [("vision と tenets", "Spec Kit"), ("KPI、予算、WIP", "CUE"), ("信頼ポリシー", "Cedar"), ("採用条件", "Rego と OPA"),
         ("QA と judge の prompt", "Promptfoo"), ("rig とベンチマーク", "Inspect AI"), ("scenario", "Gherkin"),
         ("ruleset と CODEOWNERS", "GitHub")]
cx, cw = 400, 179
for title, tool in chips:
    s.rect(cx, 120, cw, 76, "#1E293B", "#334155", rx=10)
    s.text(cx + cw / 2, 152, title, 13, 600, "#F8FAFC", "middle")
    s.text(cx + cw / 2, 176, tool, 12, 700, "#FBBF24", "middle")
    cx += cw + 6

# ---------------------------------------------------------------- people and outside services
s.rect(40, 232, 240, 1308, "#FFFFFF", "#CBD5E1", rx=16, sw=1.5)
s.text(60, 262, "人と外のサービス", 15, 800, INK)
s.lines(60, 284, ["人は固定層を書き、Issue を立て、", "レビューと Slack で関わる"], 11.5, 16, GREY)


def outside(y, icon, title, lines, h=118):
    s.rect(56, y, 208, h, "#F8FAFC", "#CBD5E1", rx=12, shadow=True)
    s.icon(68, y + 14, icon, 34)
    s.text(112, y + 38, title, 15, 700, INK)
    s.lines(70, y + 68, lines, 11.5, 16, SUB)


outside(320, "github", "GitHub", ["Issue、ラベル、担当者、PR、", "レビュー、commit status。", "merge は ruleset の条件だけ。", "役割は自分の App で読み書き"], 124)
outside(458, "slack", "Slack", ["formica を名指した相談と、", "PM の週の進み具合"], 104)
outside(576, "sentry", "Sentry", ["製品のエラーを webhook で", "送る"], 104)
s.rect(56, 694, 208, 150, "#FEF3C7", "#FCD34D", rx=12)
s.text(70, 720, "いまは mock", 13.5, 800, "#92400E")
s.lines(70, 744, ["GitHub、Slack、Sentry、Outlook は", "cluster の中の mock-* に置く。", "ClusterIP だけで外には出さない。", "本物に替えても connector は", "変わらない"], 11.5, 17, "#78350F")

# ---------------------------------------------------------------- AWS account
s.rect(300, 232, 1580, 1308, "#FFFFFF", "#FDBA74", rx=16, sw=1.8)
s.rect(300, 232, 150, 30, "#F97316", "#F97316", rx=8, sw=0)
s.text(375, 252, "AWS アカウント", 13.5, 700, "#FFFFFF", "middle")

MF, MS, MT, MD = "#FFF7ED", "#FDBA74", "#9A3412", "#7C2D12"


def aws(x, y, w, h, icon, title, lines, isz=40):
    s.rect(x, y, w, h, MF, MS, rx=12, shadow=True)
    s.icon(x + 12, y + (h - isz) / 2, icon, isz)
    s.text(x + 22 + isz, y + 28, title, 14.5, 700, MT)
    s.lines(x + 22 + isz, y + 49, lines, 11.5, 16, MD)


aws(320, 276, 230, 78, "cloudwatch", "CloudWatch", ["本物の alarm。KPI と障害"])
aws(578, 276, 300, 78, "eventbridge", "EventBridge", ["formica のバス。archive に残し", "あとから再生できる"])
aws(906, 276, 230, 78, "sqs", "SQS", ["inbox の手前で溜める。", "alarm の受け口にも使う"])
aws(1500, 276, 360, 78, "bedrock", "Amazon Bedrock", ["役割ごとのモデル。Pod Identity で呼び、", "呼び出しの記録を S3 に残す"])
s.arrow([(550, 315), (576, 315)], BLUE)
s.arrow([(878, 315), (904, 315)], BLUE)

# ---------------------------------------------------------------- EKS
s.rect(320, 378, 1540, 904, "#F8FAFC", "#60A5FA", rx=14, sw=1.8, dash="7 5")
s.icon(1806, 386, "eks", 34)
s.text(1798, 410, "EKS クラスタ (Auto Mode)", 15, 800, "#1D4ED8", "end")

# control strip
CF, CS = "#EFF6FF", "#93C5FD"
s.text(340, 410, "仕事を配る仕組み", 13.5, 800, "#1E40AF")


def ctrl(x, w, icon, title, lines):
    s.rect(x, 422, w, 100, CF, CS, rx=12, shadow=True)
    if icon:
        s.icon(x + 10, 432, icon, 30)
    s.text(x + (48 if icon else 14), 452, title, 14, 700, "#1E3A8A")
    s.lines(x + 14, 476, lines, 11.2, 15.5, "#1E40AF")


ctrl(340, 290, "crd", "formica operator", ["Agent の YAML を Deployment、", "ServiceAccount、Pod Identity、", "ScaledObject、定期実行に変える"])
ctrl(642, 220, "k8s", "KEDA", ["仕事の量で役割の Pod を", "0 から増やし、", "引き継いでから縮める"])
ctrl(874, 300, None, "Temporal", ["session ごとの workflow。役割ごとの", "namespace と task queue で配り、依存、", "承認の待ち、定期実行、停止と再実行"])
ctrl(1186, 250, None, "dispatcher", ["Aurora の mailbox と眠りの期限を", "workflow に知らせる。滞った", "session を見張って triage に渡す"])
ctrl(1448, 392, None, "connector", ["GitHub、Slack、Sentry の webhook と SQS の alarm を受け、", "形をそろえ、本文は S3 に置き、", "EventBridge に送る。inbox が役割の会話に届ける"])
s.arrow([(1480, 422), (1480, 366), (728, 366), (728, 356)], BLUE)
s.label(1330, 370, "形をそろえたイベント", 11, BLUE, "#FFFFFF")
s.arrow([(1120, 354), (1120, 400), (1180, 400), (1180, 538)], BLUE)
s.label(1180, 532, "知らせ", 11, BLUE, "#F8FAFC")

# ---------------------------------------------------------------- roles
s.rect(340, 540, 1080, 540, "#FFFFFF", "#C7D2FE", rx=14, sw=1.5)
s.text(360, 568, "役割の harness", 15, 800, "#3730A3")
s.text(360 + tw("役割の harness", 15) + 12, 568, "Pi Durable の常駐する会話。役割ごとに Deployment、IAM role、GitHub App を分ける", 11.8, 500, "#4F46E5")


def role(x, y, w, h, name, color, duty, tools, exts):
    s.rect(x, y, w, h, "#FFFFFF", color, rx=12, sw=1.6, shadow=True)
    s.rect(x, y, w, 30, color, color, rx=12, sw=0)
    s.rect(x, y + 18, w, 12, color, color, rx=0, sw=0)
    s.text(x + 12, y + 21, name, 14, 800, "#FFFFFF")
    s.lines(x + 10, y + 50, duty, 11, 15, INK, 600)
    ty = y + 52 + len(duty) * 15
    s.text(x + 10, ty, "道具", 10.5, 800, color)
    s.lines(x + 10, ty + 15, tools, 10.4, 14, SUB)
    ey = ty + 21 + len(tools) * 14
    s.text(x + 10, ey, "extension", 10.5, 800, color)
    s.lines(x + 10, ey + 15, exts, 10.4, 14, SUB)


IY, IH, IW, GAP = 640, 268, 168, 10
inner = [
    ("triage", "#0EA5E9", ["Issue と障害を受け、", "仕事にするか決める"],
     ["mark_triaged", "open_incident_issue", "open_issue_from_thread", "slack_reply", "report_formica_bug"], ["github", "context、prune"]),
    ("PM", "#6366F1", ["spec を書き、WIP の", "中で ready にする"],
     ["write_spec", "mark_ready、unmark_ready", "check_progress", "wait_for_harness", "wait_for_human", "slack_post"], ["github", "web、context、prune"]),
    ("planner", "#8B5CF6", ["spec を手順に分け、", "plan をコメントする"],
     ["make_plan (作業の session)", "write_plan"], ["github", "web、context、prune"]),
    ("QA", "#CA8A04", ["scenario を書いて", "holdout に足す"],
     ["write_scenarios", "write_regression", "append_scenario", "append_steps"], ["github"]),
    ("builder", "#2563EB", ["担当を名乗って実装し、", "通るまで仕上げて PR"],
     ["start_issue", "revise_pull_request", "release_issue", "verify (rig と playbook)"],
     ["coding (hashline)、lsp", "review、ralph、todo", "browser、provision", "subagent、memory", "web、rules、context"]),
    ("judge", "#DC2626", ["新しい sandbox で", "採点して判定する"],
     ["review_pull_request", "run_scenarios、probe", "run_final_checks", "record_verdict", "read、grep、find"], ["github、browser"]),
]
xs = []
x = 360
for name, color, duty, tools, exts in inner:
    role(x, IY, IW, IH, name, color, duty, tools, exts)
    xs.append(x)
    x += IW + 10

# signal lane above the inner loop
s.text(360, 600, "Inner Loop", 13, 800, "#1E40AF")
s.text(360 + tw("Inner Loop", 13) + 10, 600, "矢印はすべて GitHub の上の合図。ほかの役割の文章は指示ではなく引用として読む", 11.2, 500, GREY)
signals = ["formica:triaged", "spec と ready", "plan と planned", "scenarios", "PR と印のコメント"]
for i, sig in enumerate(signals):
    a = xs[i] + IW / 2
    b = xs[i + 1] + IW / 2
    s.arrow([(a, IY), (a, 622), (b - 8, 622), (b - 8, IY - 2)], "#4F46E5", sw=1.6)
    s.label((a + b) / 2, 626, sig, 10.5, "#3730A3", "#FFFFFF")
s.arrow([(xs[5] + IW / 2 + 20, IY + IH), (xs[5] + IW / 2 + 20, IY + IH + 20), (xs[4] + IW / 2, IY + IH + 20), (xs[4] + IW / 2, IY + IH + 2)],
        RED, sw=1.6, dash="5 4")
s.label((xs[4] + xs[5]) / 2 + IW / 2 + 10, IY + IH + 24, "講評と changes requested", 10.5, RED, "#FFFFFF")
s.label(xs[5] + IW / 2 + 20, IY - 34, "approve と formica/judge", 10.5, GREEN, "#FFFFFF")

# improvement loops
OY, OH = 936, 130
s.rect(360, OY, 520, OH, "#FFFFFF", "#A855F7", rx=12, sw=1.6, shadow=True)
s.rect(360, OY, 520, 30, "#A855F7", "#A855F7", rx=12, sw=0)
s.rect(360, OY + 18, 520, 12, "#A855F7", "#A855F7", rx=0, sw=0)
s.text(372, OY + 21, "Outer Loop の改善役", 14, 800, "#FFFFFF")
s.lines(372, OY + 50, ["閉じた PR、revert、Slack の反応から、planner と builder の prompt、skill、",
                       "tool の設定の新しい版を足し、ベンチマークで採ってから有効にする"], 11, 15, INK, 600)
s.text(372, OY + 92, "道具", 10.5, 800, "#A855F7")
s.text(408, OY + 92, "list_reactions、list_inner_results、read_inner_session、record_hypothesis、propose_config", 10.4, 400, SUB)
s.text(372, OY + 112, "extension", 10.5, 800, "#A855F7")
s.text(436, OY + 112, "github、web、context、prune", 10.4, 400, SUB)

s.rect(890, OY, 510, OH, "#FFFFFF", "#14B8A6", rx=12, sw=1.6, shadow=True)
s.rect(890, OY, 510, 30, "#14B8A6", "#14B8A6", rx=12, sw=0)
s.rect(890, OY + 18, 510, 12, "#14B8A6", "#14B8A6", rx=0, sw=0)
s.text(902, OY + 21, "Harness Improvement Loop の改善役 (Meta)", 14, 800, "#FFFFFF")
s.lines(902, OY + 50, ["週に一度、formica のコードを直す PR を出す。採点する Job が", "一週間の再生で比べ、formica/scorer の status で採否を残す"], 11, 15, INK, 600)
s.text(902, OY + 92, "道具", 10.5, 800, "#14B8A6")
s.text(938, OY + 92, "propose_change、list_config_history、list_recent_reactions", 10.4, 400, SUB)
s.text(902, OY + 112, "extension", 10.5, 800, "#14B8A6")
s.text(966, OY + 112, "coding、review、todo、provision、web、rules", 10.4, 400, SUB)
s.arrow([(620, OY), (620, IY + IH + 46)], "#A855F7", sw=1.6, dash="5 4")
s.label(620, OY - 8, "planner と builder の設定の版", 10.5, "#7E22CE", "#FFFFFF")

# every role
s.rect(340, 1092, 1080, 52, "#EEF2FF", "#C7D2FE", rx=12)
s.text(356, 1114, "どの役割にも入る", 12, 800, "#3730A3")
s.text(356, 1133, "guard (Cedar の信頼ポリシー)、tenets、steady、返事の task、GitHub の読み取り。書けるのは役割の App の権限の中だけ", 11.2, 500, "#4338CA")

# ---------------------------------------------------------------- work sessions and sandboxes
s.rect(1440, 540, 400, 604, "#FFF1F2", "#FDA4AF", rx=14, sw=1.5)
s.text(1458, 568, "作業の session と sandbox", 15, 800, "#9F1239")
s.lines(1458, 590, ["planner、QA、builder、judge の重い作業は、", "同じ役割の作業の session に頼む"], 11.2, 16, "#BE123C")
s.rect(1458, 628, 364, 248, "#FFFFFF", "#FB7185", rx=12, sw=1.6, shadow=True)
s.icon(1470, 640, "pod", 34)
s.icon(1508, 640, "ec2", 34)
s.text(1552, 664, "重い sandbox (Sandbox Pod)", 14, 800, "#9F1239")
s.lines(1472, 696, ["Agent Sandbox。runtimeClassName は isolated-sandbox", "Nitro Sandbox の microVM、Pod ごとに専用のカーネル",
                    "sandboxd (pi-env)。harness が Kubernetes の exec で操作",
                    "中で動くもの", "  bash、read、edit、write、grep、find、git",
                    "  rig の setup、check、製品の launch と probe", "  LSP、Chromium (browserd)、MCP の server",
                    "ServiceAccount のトークンも認証情報も持たない", "egress は NetworkPolicy で registry の proxy だけ"], 11, 16, "#4C0519")
s.rect(1458, 888, 176, 116, "#FFFFFF", "#FDA4AF", rx=12, shadow=True)
s.text(1470, 912, "軽い sandbox", 13, 800, "#9F1239")
s.lines(1470, 934, ["just-bash。harness の中の", "メモリ上のファイルで", "spec や diff を読む。", "provision で重い方へ"], 10.8, 15.5, "#4C0519")
s.rect(1646, 888, 176, 116, "#FFFFFF", "#FDA4AF", rx=12, shadow=True)
s.icon(1658, 898, "ebs", 26)
s.text(1690, 916, "眠らせる", 13, 800, "#9F1239")
s.lines(1658, 940, ["SandboxWarmPool から", "SandboxClaim で取る。", "使わない間は pause し", "EBS の作業領域だけ残す"], 10.8, 15.5, "#4C0519")
s.rect(1458, 1016, 364, 112, "#FFFFFF", "#FDA4AF", rx=12, shadow=True)
s.text(1470, 1040, "作業ツリーの受け渡し", 13, 800, "#9F1239")
s.lines(1470, 1062, ["作業ツリーは git bundle で S3 に置き、sha を記録する。", "push は harness が役割の App で行い、sandbox には", "トークンを渡さない。builder は formica/ の branch だけ"], 10.8, 15.5, "#4C0519")
s.arrow([(1420, 760), (1456, 760)], RED, sw=2)
s.label(1438, 752, "exec", 10.5, RED, "#FFF1F2")

# ---------------------------------------------------------------- proxies and evaluation
PF, PS = "#F0FDF4", "#86EFAC"
s.text(340, 1172, "外への口と評価", 13.5, 800, "#166534")


def box(x, y, w, h, title, lines, fill=PF, stroke=PS, tcol="#14532D", dcol="#166534", icon=None):
    s.rect(x, y, w, h, fill, stroke, rx=12, shadow=True)
    tx = x + 14
    if icon:
        s.icon(x + 10, y + 10, icon, 28)
        tx = x + 46
    s.text(tx, y + 28, title, 13.5, 800, tcol)
    s.lines(x + 14, y + 52, lines, 10.8, 15.5, dcol)


box(340, 1184, 250, 80, "MCP の proxy", ["認証の要る MCP を harness の側に置く。", "呼び手は TokenReview で確かめる"])
box(600, 1184, 250, 80, "web の proxy", ["AgentCore の検索とブラウザで、固定層の", "fetchDomains のサイトだけを読む"])
box(860, 1184, 250, 80, "registry の proxy", ["sandbox が出られる唯一の口。", "package registry だけ"])
box(1120, 1184, 660, 80, "評価の namespace", ["流す Job は、候補か今の版の formica を mock の上で流す。採点する Job は固定層のイメージで",
                                              "judge と QA を動かし、Rego で採否を決める。評価の sandbox は registry にも出られない"],
    "#F5F3FF", "#C4B5FD", "#4C1D95", "#5B21B6")

# ---------------------------------------------------------------- data services
s.text(420, 1310, "状態と秘密", 13.5, 800, MT)
aws(320, 1320, 300, 112, "aurora", "Aurora PostgreSQL", ["Pi Durable の session、lease、", "mailbox、backlog、設定の版。", "builder は自分の session の行だけ、", "評価の Job は別の利用者で書く"], 44)
aws(632, 1320, 330, 112, "s3", "S3", ["fixed は固定層。objects はイベントの本文、", "作業ツリーの bundle、評価の置き場。", "holdout は QA が足すだけ、judge と", "採点する Job が読む。usage は Bedrock の記録"], 44)
aws(974, 1320, 270, 112, "secrets-manager", "Secrets Manager", ["GitHub App の鍵、Slack と", "MCP のトークン。External", "Secrets が必要な Pod にだけ", "渡し、sandbox には渡さない"], 44)
aws(1256, 1320, 190, 112, "kms", "KMS", ["bucket と", "Aurora と", "Secrets の", "暗号化の鍵"], 40)
aws(1458, 1320, 190, 112, "ecr", "ECR", ["harness、", "operator、", "固定の評価の", "イメージ"], 40)
aws(1660, 1320, 200, 112, "iam", "IAM と Pod Identity", ["役割ごとの role。", "固定層と holdout は", "書けない役割を", "bucket policy で拒む"], 40)
s.lines(320, 1462, ["役割の Pod は Bedrock、Aurora、S3、Temporal、mock、proxy だけに出られる。sandbox の Pod は registry の proxy だけ。",
                    "固定層、holdout、評価の置き場は、どのループの役割からも書けない。書けるのは人間の apply と、決めた Job だけ。",
                    "Pod が落ちても lease が切れて別の Pod が session を開き直す。sandbox が落ちてもツールの誤りになるだけで、新しく取り直す。"],
        12, 22, SUB)

# arrows from the roles to the services
s.arrow([(340, 1118), (330, 1118), (330, 1318)], GREY, sw=1.6)
s.label(360, 1300, "session", 10.5, GREY, "#FFFFFF")
s.arrow([(1854, 354), (1854, 531), (1420, 531), (1420, 548)], ORANGE, sw=1.8)
s.label(1640, 535, "モデル", 10.5, ORANGE, "#F8FAFC")
# GitHub <-> roles
s.arrow([(264, 382), (296, 382), (296, 700), (338, 700)], "#334155", sw=1.8)

svg, page = s.html()
Path(sys.argv[1]).write_text(page if sys.argv[1].endswith(".html") else svg, encoding="utf-8")
