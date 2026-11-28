"""formica の詳細アーキテクチャ図。docs/assets/architecture.png を tools/diagrams/render.sh で書き出す。

Managed Agents の三つの分け方に沿って色を分ける。brain は役割の harness (青)、hands は sandbox (赤)、session は Aurora の記録 (紫)。
認証情報は proxy だけが持つ (緑)。矢印には、何がどの口を通るかを書く。
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from svgkit import Svg, tw  # noqa: E402

W, H = 2240, 1580
s = Svg(W, H, bg="#F6F7FB")

INK, SUB, GREY = "#0F172A", "#475569", "#64748B"
BRAIN, HANDS, SESSION, CRED, CTRL, AWS = "#2563EB", "#E11D48", "#7C3AED", "#059669", "#0EA5E9", "#EA580C"


def panel(x, y, w, h, title, color, sub=None, fill="#FFFFFF", icon=None, dash=None, below=False):
    s.rect(x, y, w, h, fill, color, rx=16, sw=1.8, dash=dash)
    tx = x + 18
    if icon:
        s.icon(x + 14, y + 12, icon, 28)
        tx = x + 50
    s.text(tx, y + 33, title, 16, 800, color)
    if sub and (below or tw(sub, 12) + tw(title, 16) + 60 > w):
        s.text(tx, y + 54, sub, 12, 500, GREY)
    elif sub:
        s.text(tx + tw(title, 16) + 12, y + 33, sub, 12, 500, GREY)


def node(x, y, w, h, icon, title, lines=(), color=INK, fill="#FFFFFF", stroke="#CBD5E1", isz=34):
    s.rect(x, y, w, h, fill, stroke, rx=12, sw=1.4, shadow=True)
    s.icon(x + 12, y + (h - isz) / 2 if not lines else y + 12, icon, isz)
    s.text(x + isz + 22, y + 26, title, 13.5, 800, color)
    s.lines(x + isz + 22, y + 45, list(lines), 11, 15, SUB)


def chip(x, y, label, color, icon=None):
    w = tw(label, 11.5) + (40 if icon else 22)
    s.rect(x, y, w, 26, "#FFFFFF", color, rx=13, sw=1.3)
    if icon:
        s.icon(x + 6, y + 3, icon, 20)
    s.text(x + (30 if icon else 11), y + 17.5, label, 11.5, 700, color)
    return w


# ---------------------------------------------------------------- title and legend
s.text(40, 56, "formica", 34, 800, INK)
s.text(40 + tw("formica", 34) + 16, 56, "詳細アーキテクチャ", 22, 600, SUB)
s.text(40, 88, "brain (役割の harness)、hands (sandbox)、session (Aurora の記録) を分け、認証情報は proxy だけが持つ。役割どうしは GitHub と Slack の上の合図で話す",
       14, 500, GREY)
lx = 1500
for label, color in [("brain  役割の harness", BRAIN), ("hands  sandbox", HANDS), ("session  記録", SESSION), ("認証情報を持つ proxy", CRED), ("仕事を配る仕組み", CTRL)]:
    s.rect(lx, 40, 14, 14, color, color, rx=4, sw=0)
    s.text(lx + 20, 52, label, 12, 700, INK)
    lx += tw(label, 12) + 44

# ---------------------------------------------------------------- left: people, GitHub, fixed layer, operator's directory
panel(30, 118, 300, 1410, "人と外のサービス", INK)
node(46, 168, 268, 78, "github", "GitHub", ["Issue、PR、レビュー、ラベル、status", "役割ごとの GitHub App で読み書き"])
node(46, 258, 268, 64, "slack", "Slack", ["formica を名指した相談と週の進み"])
node(46, 334, 268, 64, "sentry", "Sentry", ["製品のエラーを webhook で送る"])
s.rect(46, 412, 268, 74, "#F8FAFC", "#CBD5E1", rx=12, dash="5 4")
s.text(60, 436, "人", 13.5, 800, INK)
s.lines(60, 456, ["Issue を立て、PR をレビューし、固定層を書く", "エージェントに prompt は書かない"], 11, 15, SUB)

panel(46, 504, 268, 470, "製品のリポジトリ", "#B45309", fill="#FFFBEB", icon="github")
s.text(62, 566, ".formica  固定層", 13.5, 800, "#92400E")
fx = 62
fy = 582
for (label, icon) in [("vision と tenets", None), ("rules.cue", None), ("trust.cedar", "cedar"), ("adoption の Rego", "opa"), ("rig と playbook", None), ("QA と judge の prompt", None)]:
    chip(fx, fy, label, "#B45309", icon)
    fy += 32
s.lines(62, fy + 18, ["CODEOWNERS と ruleset で人に縛る。", "judge も .formica に触る PR を人に回す"], 11, 15, "#92400E")
node(62, fy + 52, 236, 70, "github-actions", "formica-fixed-layer.yml", ["main に入ったら検証して", "apply role で S3 に置く"], color="#92400E", isz=30)
s.text(62, fy + 150, "製品のコード", 13, 800, "#92400E")
s.lines(62, fy + 168, ["builder が formica/ の branch に push し、", "judge の approve と CI で merge"], 11, 15, "#92400E")

panel(46, 992, 268, 250, "運用者の手元", "#334155", sub="git に置かない", fill="#F8FAFC", icon="terraform")
s.lines(62, 1060, ["instance のディレクトリ", "  infra の Terraform の root", "  deploy/instance.json", "  sandbox/Dockerfile",
                   "  benchmark/  採点の scenario", "state は S3 に置き、", "benchmark は infra/benchmark で置く"], 11.2, 18, SUB)

node(46, 1258, 268, 76, "docker", "release のイメージ", ["harness、sandbox、operator、", "evaluator。版の tag で固定"], isz=32)
node(46, 1346, 268, 76, "go", "Go と TypeScript", ["operator と Temporal の拡張は Go、", "harness と道具は TypeScript"], isz=32)
node(46, 1434, 268, 76, "k8s", "Agent の YAML", ["kubectl get agents で役割が見える。", "宣言を書き換えるだけで足し外し"], isz=32)

# ---------------------------------------------------------------- ingress
panel(350, 118, 250, 560, "入り口", AWS, icon="api-gateway")
node(366, 168, 218, 78, "api-gateway", "API Gateway", ["GitHub と Sentry の webhook", "だけを受ける公開の口"], isz=32)
node(366, 262, 218, 78, "lambda", "webhook の Lambda", ["署名を確かめ、本文を S3、", "形をそろえて bus へ"], isz=32)
node(366, 356, 218, 78, "eventbridge", "EventBridge", ["formica のバス。archive に", "残し、再生できる"], isz=32)
node(366, 450, 218, 78, "sqs", "SQS", ["inbox の手前で溜める。", "alarm の受け口にも使う"], isz=32)
node(366, 544, 218, 78, "cloudwatch-alarm", "CloudWatch", ["KPI と障害の alarm", "PM と triage を起こす"], isz=32)
s.arrow([(314, 225), (364, 225)], GREY, sw=1.8)
s.label(338, 240, "webhook", 10.5, GREY, "#F6F7FB")
s.arrow([(475, 246), (475, 260)], AWS, sw=1.8)
s.arrow([(475, 340), (475, 354)], AWS, sw=1.8)
s.arrow([(475, 434), (475, 448)], AWS, sw=1.8)
s.arrow([(475, 544), (475, 530)], AWS, sw=1.8)

panel(350, 700, 250, 828, "VPC の守り", "#334155", icon="vpc", fill="#F8FAFC")
node(366, 750, 218, 78, "route-53", "DNS Firewall", ["許した名前のほかは", "引かせない"], isz=32)
node(366, 844, 218, 78, "nat-gateway", "NAT gateway", ["外に出られるのは", "proxy の Pod だけ"], isz=32)
node(366, 938, 218, 78, "vpc-endpoint", "VPC endpoint", ["Bedrock、S3、Secrets", "Manager は VPC の中で"], isz=32)
node(366, 1032, 218, 78, "k8s-netpol", "NetworkPolicy", ["役割、sandbox、proxy の", "出口を一つずつ絞る"], isz=32)
node(366, 1126, 218, 78, "iam-role", "Pod Identity", ["役割ごとの IAM role。", "sandbox には付けない"], isz=32)
node(366, 1220, 218, 78, "kms", "KMS", ["bucket と Aurora と", "Secrets の鍵"], isz=32)
node(366, 1314, 218, 78, "ecr", "ECR", ["harness と evaluator の", "イメージ。版で固定"], isz=32)
node(366, 1408, 218, 78, "secrets-manager", "Secrets Manager", ["External Secrets が", "proxy の Pod にだけ写す"], isz=32)

# ---------------------------------------------------------------- EKS
panel(620, 118, 1180, 1410, "Amazon EKS (Auto Mode)", "#1D4ED8", sub="Kubernetes ネイティブ。Agent の CRD から役割の Deployment、ServiceAccount、IAM、KEDA、定期実行を作る",
      fill="#F8FAFF", icon="eks", dash="7 5", below=True)

# control row
CTL_Y = 172
s.text(1580, CTL_Y - 18, "仕事を配る仕組み", 13.5, 800, CTRL)
node(640, CTL_Y + 18, 270, 96, "crd", "formica operator", ["Agent の YAML を Deployment、", "ServiceAccount、Pod Identity、", "ScaledObject、定期実行に変える"], color="#075985", stroke="#7DD3FC")
node(924, CTL_Y + 18, 230, 96, "keda", "KEDA", ["Aurora の desired_replicas で", "役割を 0 から増やし、", "引き継いでから縮める"], color="#075985", stroke="#7DD3FC")
node(1168, CTL_Y + 18, 290, 96, "k8s-deploy", "Temporal と dispatcher", ["session ごとの workflow。依存、", "承認と期限の待ち、定期実行、", "停止と再実行、優先度"], color="#075985", stroke="#7DD3FC")
node(1472, CTL_Y + 18, 312, 96, "k8s-svc", "connector と inbox", ["SQS から受け、mock と本物の", "GitHub、Slack、Sentry をそろえ、", "役割の会話の mailbox に届ける"], color="#075985", stroke="#7DD3FC")

# brain
BR_Y = 304
panel(640, BR_Y, 840, 432, "brain", BRAIN, sub="役割の harness。Pi Durable の会話で、状態は持たない。落ちたら別の Pod が session を開き直す", fill="#FFFFFF")
roles = [
    ("triage", ["Issue と障害を受け、", "仕事にするか決める"]),
    ("PM", ["spec を書き、WIP の", "中で ready にする"]),
    ("planner", ["spec を手順に分けて", "plan を書く"]),
    ("QA", ["受け入れの scenario を", "holdout に足す"]),
    ("builder", ["担当を名乗り、通る", "まで作って PR を出す"]),
    ("judge", ["新しい sandbox で", "確かめて判定する"]),
    ("Outer", ["prompt、skill、設定の", "新しい版を足す"]),
    ("Meta", ["formica のコードを", "直す PR を週に一度"]),
]
for i, (name, duty) in enumerate(roles):
    cx = 656 + (i % 4) * 204
    cy = BR_Y + 58 + (i // 4) * 104
    s.rect(cx, cy, 194, 92, "#EFF6FF", "#93C5FD", rx=12, sw=1.4, shadow=True)
    s.icon(cx + 10, cy + 12, "pod", 30)
    s.text(cx + 48, cy + 32, name, 14, 800, "#1E3A8A")
    s.lines(cx + 12, cy + 62, duty, 10.8, 14.5, "#1E40AF")
s.rect(656, BR_Y + 272, 808, 146, "#F8FAFC", "#BFDBFE", rx=12)
s.text(672, BR_Y + 298, "どの役割にも入るもの", 12.5, 800, "#1E3A8A")
ext = [("guard (Cedar)", "cedar"), ("tenets", None), ("context (acp-kernel)", None), ("prune", None), ("steady", None), ("返事の task", None)]
ex = 672
for label, icon in ext:
    ex += chip(ex, BR_Y + 310, label, BRAIN, icon) + 8
s.text(672, BR_Y + 364, "builder だけ", 12.5, 800, "#1E3A8A")
ex = 672
for label in ["coding (hashline)", "lsp", "review", "ralph", "browser", "provision", "subagent", "memory"]:
    ex += chip(ex, BR_Y + 376, label, BRAIN) + 8

# proxies
PX_X, PX_Y = 1496, 304
panel(PX_X, PX_Y, 288, 432, "proxy", CRED, sub="認証情報はここだけ", fill="#FFFFFF")
node(PX_X + 14, PX_Y + 52, 260, 84, "vault", "認証の proxy", ["役割の GitHub App と Slack の bot", "として名乗る。TokenReview で", "formica-<役割> だけを通す"], color="#065F46", stroke="#6EE7B7")
node(PX_X + 14, PX_Y + 146, 260, 84, "k8s-svc", "MCP の proxy", ["認証の要る MCP の token を", "持ち、harness は名乗るだけ"], color="#065F46", stroke="#6EE7B7")
node(PX_X + 14, PX_Y + 240, 260, 84, "k8s-svc", "web の proxy", ["AgentCore の検索とブラウザで、", "固定層の fetchDomains だけ読む"], color="#065F46", stroke="#6EE7B7")
node(PX_X + 14, PX_Y + 334, 260, 84, "k8s-netpol", "GitHub と registry の口", ["名前で絞った squid。GitHub は", "認証の proxy、registry は sandbox"], color="#065F46", stroke="#6EE7B7")
s.arrow([(1480, 400), (1508, 400)], CRED, sw=2)
s.label(1494, 392, "SA token", 10, CRED, "#F8FAFF")

# hands
HA_Y = 756
panel(640, HA_Y, 1144, 330, "hands", HANDS, sub="Agent Sandbox の microVM。使い捨てで、落ちても tool の誤りになるだけ。ServiceAccount の token も認証情報も持たない", fill="#FFFFFF")
node(656, HA_Y + 52, 360, 150, "ec2", "重い sandbox (Nitro Sandbox)", ["SandboxWarmPool から SandboxClaim で取る。", "Pod ごとに専用のカーネル。sandboxd が", "bash、read、edit、grep、git、rig の", "check と launch と probe、Chromium、LSP、", "MCP の server を動かす"], color="#9F1239", stroke="#FDA4AF", isz=36)
node(1030, HA_Y + 52, 236, 150, "pod", "軽い sandbox", ["harness の中の just-bash。", "spec や diff を読むだけなら", "Pod を取らない。要るときだけ", "provision で重い方へ"], color="#9F1239", stroke="#FDA4AF", isz=32)
node(1280, HA_Y + 52, 236, 150, "ebs", "眠らせる", ["使わない間は pause し、", "Pod を手放して EBS の", "作業領域だけ残す。", "ResourceQuota で数を抑える"], color="#9F1239", stroke="#FDA4AF", isz=32)
node(1530, HA_Y + 52, 238, 150, "k8s-ns", "namespace を分ける", ["builder、judge、Meta、", "評価、採点で別々。judge の", "sandbox に builder は", "触れない"], color="#9F1239", stroke="#FDA4AF", isz=32)
s.rect(656, HA_Y + 216, 1112, 98, "#FFF1F2", "#FECDD3", rx=12)
s.text(672, HA_Y + 242, "作業ツリーの受け渡し", 12.5, 800, "#9F1239")
s.lines(672, HA_Y + 264, ["sandbox は GitHub に出ず、token も持たない。harness が作業ツリーを git bundle にして S3 に置き、sha を記録する。",
                          "push は harness が認証の proxy を通して役割の App で行う。builder が push できるのは formica/ の branch だけ"], 11.2, 18, "#881337")
s.arrow([(900, 736), (900, 806)], HANDS, sw=2.2)
s.label(820, 750, "Kubernetes の exec で sandboxd", 10.5, HANDS, "#F8FAFF")

# evaluation
EV_Y = 1106
panel(640, EV_Y, 1144, 206, "評価", "#7C3AED", sub="新しい版は、今の版に勝ったときだけ採る", fill="#FFFFFF")
node(656, EV_Y + 52, 360, 136, "k8s-job", "流す Job", ["候補か今の版の formica を、mock の上で", "ベンチマークと一週間の再生で流す。", "candidate の DB 利用者は、決めた一回の", "schema の外に触れない"], color="#5B21B6", stroke="#C4B5FD", isz=32)
node(1030, EV_Y + 52, 360, 136, "k8s-job", "採点する Job", ["固定層のイメージで judge と QA を動かし、", "holdout の scenario で採点する。", "Bedrock の記録からお金を数える"], color="#5B21B6", stroke="#C4B5FD", isz=32)
node(1404, EV_Y + 52, 364, 136, "opa", "採否 (Rego と OPA)", ["outer.rego と meta.rego が決める。", "Meta が自動で merge してよいのは", "builder の process でだけ読む", "ファイルだけ。formica/scorer の status"], color="#5B21B6", stroke="#C4B5FD", isz=32)

# session strip inside EKS bottom
s.rect(640, 1330, 1144, 180, "#FAF5FF", "#C4B5FD", rx=14, sw=1.6)
s.icon(656, 1344, "k8s-cronjob", 28)
s.text(694, 1366, "session と仕事の流れ", 15, 800, SESSION)
s.lines(656, 1396, ["Pi Durable は一つの session の中を記録する。モデルの呼び出し、道具の呼び出し、hook、checkpoint を Aurora に書き、context はそこから毎回組み立てる。",
                    "Temporal は session をまたぐ流れを受け持つ。どの worker が動かすか、落ちた worker の session をどこへ移すか、待ちと期限、定期実行、停止と再実行。",
                    "Pod が落ちても lease が切れて別の Pod が開き直す。KEDA は Bedrock の quota、Aurora の接続、sandbox の数を越えては増やさない。",
                    "役割どうしの専用の経路は作らない。依頼も返事も、Issue、PR、レビュー、ラベル、担当者、Slack のスレッドで渡す。"], 11.6, 24, "#4C1D95")

# ---------------------------------------------------------------- right: AWS data and model
panel(1820, 118, 390, 1410, "AWS のデータとモデル", AWS, icon="s3")
node(1836, 168, 358, 140, "aurora", "Aurora PostgreSQL", ["session の記録、lease、mailbox、", "backlog、設定の版、scaling の指標。", "builder と candidate は行の決まりと", "列の権限と接続の上限で縛った利用者"], color=SESSION, stroke="#C4B5FD", isz=40)
node(1836, 324, 358, 156, "s3", "S3", ["fixed  固定層。apply role だけが書く", "objects  イベントの本文、git bundle", "holdout  QA が足すだけ。judge が読む", "usage  Bedrock の呼び出しの記録", "state  Terraform の state"], color="#9A3412", stroke="#FDBA74", isz=40)
node(1836, 496, 358, 110, "bedrock", "Amazon Bedrock", ["役割ごとのモデル。Pod Identity で呼び、", "TPM は固定層の上限の中で分け合う"], color="#9A3412", stroke="#FDBA74", isz=40)
node(1836, 622, 358, 96, "ec2", "Bedrock AgentCore", ["web の検索とブラウザ。web の", "proxy の role だけが呼べる"], color="#9A3412", stroke="#FDBA74", isz=36)
node(1836, 734, 358, 96, "cloudwatch", "CloudWatch", ["KPI の metric と alarm。", "障害は SQS を通って triage へ"], color="#9A3412", stroke="#FDBA74", isz=36)
node(1836, 846, 358, 96, "iam", "IAM", ["固定層と holdout は、書けない", "役割を bucket policy で拒む"], color="#9A3412", stroke="#FDBA74", isz=36)
node(1836, 958, 358, 96, "terraform", "Terraform", ["AWS の基盤はすべて IaC。", "state は S3、lock も S3"], color="#9A3412", stroke="#FDBA74", isz=36)
s.rect(1836, 1070, 358, 440, "#FFF7ED", "#FED7AA", rx=12)
s.text(1852, 1096, "どこから何に届くか", 13, 800, "#9A3412")
s.lines(1852, 1122, [
    "役割の harness",
    "  Aurora、S3、Bedrock、Temporal、",
    "  proxy だけ。インターネットには出ない",
    "sandbox",
    "  registry の proxy だけ。評価の",
    "  sandbox はそこにも出ない",
    "proxy",
    "  決めた外の名前だけ。DNS Firewall",
    "  と NetworkPolicy の両方で絞る",
    "人と CI",
    "  固定層と holdout と評価の置き場に",
    "  書けるのは、人の apply と決めた Job",
    "  だけ。どのループの役割も書けない",
], 11.2, 18, "#7C2D12")

# ---------------------------------------------------------------- cross arrows (枠の間の溝だけを通す)
# GitHub の webhook から入り口へ。
# SQS から connector へ。仕事を配る仕組みと brain の間の溝を通る。
s.arrow([(600, 489), (610, 489), (610, 294), (1690, 294), (1690, 292)], AWS, sw=1.8)
s.label(1150, 298, "SQS から形をそろえたイベント", 10.5, AWS, "#F8FAFF")
# 仕事を配る仕組みから brain へ。
s.arrow([(1040, 290), (1040, 302)], CTRL, sw=1.8)
s.arrow([(1310, 290), (1310, 302)], CTRL, sw=1.8)
s.label(1004, 286, "Pod の数", 10, CTRL, "#F8FAFF")
s.label(1270, 286, "drive", 10, CTRL, "#F8FAFF")
# brain から Aurora と Bedrock へ。brain と hands の間の溝から右の溝を上る。
s.arrow([(1380, 736), (1380, 744), (1806, 744), (1806, 238), (1834, 238)], SESSION, sw=1.8)
s.label(1806, 600, "記録", 10.5, SESSION, "#F6F7FB")
s.arrow([(1420, 736), (1420, 748), (1814, 748), (1814, 550), (1834, 550)], AWS, sw=1.8)
s.label(1814, 660, "モデル", 10.5, AWS, "#F6F7FB")
# 認証の proxy から GitHub と Slack へ。右の溝から上の溝を通る。
s.arrow([(1784, 400), (1798, 400), (1798, 108), (340, 108), (340, 180), (316, 180)], CRED, sw=1.8, dash="6 4")
s.label(1060, 112, "認証の proxy が、GitHub と Slack に役割の App として名乗る", 10.5, CRED, "#F6F7FB")
s.arrow([(340, 180), (340, 290), (316, 290)], CRED, sw=1.8, dash="6 4")
# 固定層の CI から S3 の fixed へ。下の溝を通る。
s.arrow([(298, 870), (338, 870), (338, 1542), (1810, 1542), (1810, 400), (1834, 400)], "#B45309", sw=1.6, dash="6 4")
s.label(1060, 1546, "製品のリポジトリの main から、固定層を S3 の fixed に置く", 10.5, "#B45309", "#F6F7FB")

svg, page = s.html()
Path(sys.argv[1]).write_text(page if sys.argv[1].endswith(".html") else svg, encoding="utf-8")
