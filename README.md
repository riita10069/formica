formica は、人間がコードを書かず、レビューもしない Software Factory を AWS の上に作る試みです。人間が書くのは製品の vision と、評価と規則を決める固定層だけです。あとはエージェントが Slack、GitHub、Sentry、CloudWatch、Outlook のイベントを見ながら task を積み、実装し、検証し、merge します。

インフラは EKS の上に置き、すべて Terraform で管理します。いまは設計の段階で、動くコードはまだありません。外部サービスには実際にはつながず、CloudWatch 以外は mock で作ります。

| 文書 | 中身 |
|---|---|
| [docs/architecture.md](docs/architecture.md) | session、harness、sandbox の分け方と、EKS への載せ方 |
| [docs/loops.md](docs/loops.md) | Inner Loop、Outer Loop、Harness Improvement Loop と固定層 |
| [docs/agents.md](docs/agents.md) | エージェントの役割と、常駐する PM |
| [docs/events.md](docs/events.md) | イベントの取り込みと mock |
| [docs/trust.md](docs/trust.md) | 信頼ポリシー、外への出力、権限 |
| [docs/fixed-layer.md](docs/fixed-layer.md) | 固定層を書く形式と、検証に使う道具 |

ライセンスは MIT です。
