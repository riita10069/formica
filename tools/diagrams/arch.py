import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from svgkit import Svg, tw  # noqa: E402

W, H = 1680, 1196
s = Svg(W, H)

INK, SUB = "#0F172A", "#475569"
BLUE = "#2563EB"
GREY = "#64748B"

# ---------------------------------------------------------------- title
s.text(48, 60, "formica", 32, 800, INK)
s.text(48 + tw("formica", 32) + 14, 60, "アーキテクチャ", 22, 500, SUB)
s.text(48, 90, "人間がコードを書かず、レビューもしない Software Factory。イベントを受けて常駐エージェントが task を積み、実装し、検証し、merge する",
       14.5, 400, GREY)

# ---------------------------------------------------------------- fixed layer
s.rect(40, 112, 1600, 120, "#0F172A", "#0F172A", rx=16, sw=0)
s.text(64, 152, "固定層", 21, 800, "#FFFFFF")
s.lines(64, 178, ["人間が書くのはここだけ", "private な instance のリポジトリから", "Terraform で apply。ループは読むだけ"],
        12, 17, "#CBD5E1")
chips = [("vision と constitution", "Spec Kit"), ("KPI、予算、WIP", "CUE"), ("信頼ポリシー", "Cedar"),
         ("採用条件", "Rego と OPA"), ("QA と judge の prompt", "Promptfoo"), ("rig とベンチマーク", "Inspect AI"),
         ("scenario", "Gherkin")]
cx, cw = 300, 182
for title, tool in chips:
    s.rect(cx, 132, cw, 80, "#1E293B", "#334155", rx=10)
    s.text(cx + cw / 2, 166, title, 14, 600, "#F8FAFC", "middle")
    s.text(cx + cw / 2, 190, tool, 12.5, 700, "#FBBF24", "middle")
    cx += cw + 9

# ---------------------------------------------------------------- AWS account
s.rect(40, 256, 1600, 912, "#FFFFFF", "#FDBA74", rx=16, sw=1.8)
s.rect(40, 256, 168, 30, "#F97316", "#F97316", rx=8, sw=0)
s.text(124, 276, "AWS アカウント", 13.5, 700, "#FFFFFF", "middle")

MF, MS, MT, MD = "#FFF7ED", "#FDBA74", "#9A3412", "#7C2D12"
s.card(64, 300, 200, 72, "CloudWatch", ["本物の alarm"], MF, MS, MT, MD)
s.card(300, 300, 270, 72, "EventBridge", ["formica バス。archive で再生できる"], MF, MS, MT, MD)
s.card(606, 300, 190, 72, "SQS", ["inbox の手前で溜める"], MF, MS, MT, MD)
s.card(990, 300, 250, 72, "Amazon Bedrock", ["Pod Identity で呼ぶ。API キーなし"], MF, MS, MT, MD)
s.arrow([(264, 336), (298, 336)], BLUE)
s.arrow([(570, 336), (604, 336)], BLUE)

# ---------------------------------------------------------------- EKS
s.rect(64, 404, 1552, 620, "#F8FAFC", "#60A5FA", rx=14, sw=1.8, dash="7 5")
s.text(1596, 430, "EKS クラスタ", 15, 800, "#1D4ED8", "end")
s.text(1596 - tw("EKS クラスタ", 15) - 12, 430, "Kubernetes 1.36 以上", 12, 500, GREY, "end")

# mocks
s.rect(84, 452, 214, 552, "#F1F5F9", "#CBD5E1", rx=12, dash="5 4")
s.text(102, 480, "mock", 16, 800, "#334155")
s.text(102, 500, "ClusterIP。外には出さない", 12, 400, GREY)
mocks = [("mock-slack", "Socket Mode の形"), ("mock-github", "webhook の形、git も置く"),
         ("mock-sentry", "webhook の形"), ("mock-outlook", "Graph delta query の形")]
for i, (t, d) in enumerate(mocks):
    s.card(100, 518 + i * 80, 182, 66, t, [d], "#FFFFFF", "#CBD5E1", "#334155", GREY, 14, 11.5)
s.lines(102, 868, ["本物につなぎ替えても", "connector は変わらない"], 12, 18, GREY)
s.lines(102, 928, ["formica の PR、merge、", "Slack の返信もここに書く"], 12, 18, "#334155", 600)

# events into the bus and into triage
s.arrow([(190, 452), (190, 392), (420, 392), (420, 374)], BLUE)
s.label(305, 397, "connector が送る", col=BLUE, bg="#FFFFFF")
s.arrow([(701, 372), (701, 436), (1026, 436), (1026, 528)], BLUE)
s.label(864, 441, "イベント", col=BLUE, bg="#F8FAFC")

# ---------------------------------------------------------------- brain
s.rect(318, 452, 820, 552, "#EEF2FF", "#818CF8", rx=12, sw=1.6)
s.text(338, 480, "brain", 17, 800, "#3730A3")
s.text(338 + tw("brain", 17) + 10, 480, "harness は Pi Durable。役割ごとの Deployment で、状態は持たない", 12.5, 500, "#4338CA")

# row 1: improvement loops and resident agents
s.rect(338, 498, 382, 104, "#FFFFFF", "#C7D2FE", rx=10)
s.text(352, 518, "改善するループ", 12, 700, "#6366F1")
s.card(352, 528, 176, 62, "Outer Loop", ["prompt と skill を直す"], "#F5F3FF", "#A78BFA", "#5B21B6", "#6D28D9", 14.5, 11.5)
s.card(538, 528, 172, 62, "Harness Improvement", ["formica 自身を直す"], "#F0FDFA", "#5EEAD4", "#115E59", "#0F766E", 13.5, 11.5)
s.rect(738, 498, 380, 104, "#FFFFFF", "#C7D2FE", rx=10)
s.text(752, 518, "常駐する会話", 12, 700, "#6366F1")
s.card(752, 528, 156, 62, "PM", ["決めて、渡して、調整"], "#FFFFFF", "#A5B4FC", "#312E81", "#4338CA", 15, 11.5)
s.card(948, 528, 156, 62, "triage", ["重複を除き、まとめる"], "#FFFFFF", "#A5B4FC", "#312E81", "#4338CA", 15, 11.5)
s.arrow([(948, 559), (910, 559)], "#4F46E5")
s.label(929, 552, "候補", 10.5, "#4F46E5", "#FFFFFF")

# PM hands specs to planner and QA
s.arrow([(830, 590), (830, 611), (470, 611), (470, 654)], "#4F46E5")
s.arrow([(830, 611), (1026, 611), (1026, 654)], "#4F46E5")
s.label(640, 615, "spec", 11, "#4F46E5", "#EEF2FF")

# row 2: inner loop
s.rect(338, 624, 780, 142, "#FFFFFF", "#93C5FD", rx=10)
s.text(352, 646, "Inner Loop", 12.5, 800, BLUE)
s.text(488, 646, "task ごと。Ralph の形で止まらない", 12, 600, BLUE)
s.card(352, 656, 160, 88, "planner", ["spec を手順に分ける"], "#EFF6FF", "#93C5FD", "#1E3A8A", "#1D4ED8", 15, 11.5)
s.card(544, 656, 180, 88, "builder", ["実装、ビルド、テスト", "終わるまで続けさせる"], "#EFF6FF", "#93C5FD", "#1E3A8A", "#1D4ED8", 15, 11.5)
s.card(756, 656, 160, 88, "judge", ["scenario を流して", "satisfaction を出す"], "#EFF6FF", "#93C5FD", "#1E3A8A", "#1D4ED8", 15, 11.5)
s.card(948, 656, 156, 88, "QA", ["scenario を書く", "足すだけで消さない"], "#FEFCE8", "#FDE047", "#713F12", "#854D0E", 15, 11.5)
s.arrow([(512, 700), (542, 700)], BLUE)
s.arrow([(724, 700), (754, 700)], BLUE)
s.arrow([(836, 744), (836, 756), (634, 756), (634, 746)], "#94A3B8", sw=1.6)
s.label(735, 760, "講評だけ返す", 10.5, GREY, "#FFFFFF")

# row 3: extensions
s.rect(338, 784, 780, 74, "#FFFFFF", "#C7D2FE", rx=10)
s.text(352, 805, "extension  Oh My Pi の水準の道具を、実行だけ sandbox に送る形で作り直す", 12, 700, "#4F46E5")
px = 352
for name in ["coding  hashline", "lsp", "mcp", "subagent", "memory", "context  acp-kernel", "review", "guard  Cedar", "ralph"]:
    px += s.pill(px, 818, name, 11.5) + 7

# row 4: in-process pieces
s.card(338, 876, 252, 110, "publisher", ["sandbox から bundle を受け取り", "harness 側で push と PR"], "#FFFFFF", "#C7D2FE", "#312E81", SUB, 15, 12)
s.card(604, 876, 252, 110, "just-bash", ["軽い sandbox。harness の中で", "メモリ上のファイルシステム"], "#FFFFFF", "#C7D2FE", "#312E81", SUB, 15, 12)
s.card(870, 876, 248, 110, "MCP proxy", ["認証情報が要る MCP は", "sandbox ではなくここで動かす"], "#FFFFFF", "#C7D2FE", "#312E81", SUB, 15, 12)
s.arrow([(338, 931), (300, 931)], "#4F46E5")

# ---------------------------------------------------------------- hands
s.rect(1190, 452, 406, 552, "#FFF1F2", "#FB7185", rx=12, sw=1.6)
s.text(1210, 480, "hands", 17, 800, "#9F1239")
s.text(1210 + tw("hands", 17) + 10, 480, "Agent Sandbox と EKS の Nitro Sandbox", 12.5, 500, "#BE123C")
s.card(1208, 498, 370, 64, "SandboxWarmPool", ["起動済みの Pod を待たせ、SandboxClaim で取る"], "#FFFFFF", "#FDA4AF", "#881337", "#9F1239", 14, 11.5)
for off in (16, 8):
    s.rect(1208 + off, 586 + off, 340, 214, "#FFE4E6", "#FDA4AF", rx=10)
s.rect(1208, 586, 340, 214, "#FFFFFF", "#FB7185", rx=10, shadow=True)
s.text(1226, 616, "Sandbox Pod", 15.5, 800, "#881337")
s.lines(1226, 644, ["runtimeClassName は isolated-sandbox", "Nitro の microVM、Pod ごとに専用カーネル",
                    "中で sandboxd、pi-env、LSP が動く", "認証情報を持たない",
                    "egress は registry の proxy だけ", "壊れたら作り直す。tool のエラーで返る"], 12, 22, "#4C0519")
s.card(1208, 844, 370, 70, "使わない間は pause", ["計算資源を手放し、EBS の作業領域だけ残す"], "#FFFFFF", "#FDA4AF", "#881337", "#9F1239", 14, 11.5)
s.card(1208, 926, 370, 62, "Pod ごとの Cedar policy", ["Nitro Sandbox が guest の中で強制する"], "#FFFFFF", "#FDA4AF", "#881337", "#9F1239", 13.5, 11.5)
s.arrow([(1138, 700), (1206, 700)], "#E11D48", sw=2.4)
s.label(1164, 690, "execute", 11.5, "#E11D48", "#F8FAFC")

# Bedrock
s.arrow([(1080, 452), (1080, 374)], "#EA580C")
s.label(1080, 397, "モデル", 11, "#EA580C", "#FFFFFF")

# ---------------------------------------------------------------- bottom managed services
s.card(318, 1056, 300, 92, "Aurora PostgreSQL", ["session、backlog、memory を置く", "lease で書き手を一つに保つ"], MF, MS, MT, MD)
s.card(650, 1056, 330, 92, "S3", ["イベント本文、作業ツリーの bundle", "holdout は QA が足し、judge が読む"], MF, MS, MT, MD)
s.card(1012, 1056, 260, 92, "Secrets Manager", ["GitHub のトークン", "MCP の認証情報"], MF, MS, MT, MD)
s.card(1304, 1056, 292, 92, "EBS", ["sandbox の作業領域", "pause しても残る"], MF, MS, MT, MD)
s.arrow([(468, 1004), (468, 1054)], GREY)
s.label(468, 1033, "session", 11, GREY, "#FFFFFF")
s.arrow([(815, 1004), (815, 1054)], GREY)
s.arrow([(1100, 1004), (1100, 1054)], GREY)
s.label(1100, 1033, "トークン", 11, GREY, "#FFFFFF")
s.arrow([(1393, 1004), (1393, 1054)], GREY)

svg, page = s.html()
out = Path(sys.argv[1])
out.write_text(page)
