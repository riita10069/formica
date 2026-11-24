![formica のアーキテクチャ](docs/assets/architecture.png)

formica は、人間がコードを書かず、レビューもしない Software Factory を AWS の上に作る試みです。人間が書くのは製品の vision と、評価と規則を決める固定層だけです。あとはエージェントが Slack、GitHub、Sentry、CloudWatch、Outlook のイベントを見ながら task を積み、実装し、検証し、merge します。

インフラは EKS の上に置き、すべて Terraform で管理します。外部サービスには実際にはつながず、CloudWatch 以外は mock で作ります。docs の要件と、それを実装したファイルとテストの対応は [docs/requirements.md](docs/requirements.md) にあります。

検査はすべて nix の devShell の道具で動き、`make check` で一度に流せます。PostgreSQL、nats-server、kube-apiserver は手元で立て、モデルは偽物に差し替えるので、AWS にも外のサービスにもつなぎません。

| ディレクトリ | 中身 |
|---|---|
| packages/core | イベント、バス、固定層の規則、秘密の読み方などの共通の型 |
| packages/storage-postgres | Aurora PostgreSQL の上の Pi Durable の storage と lease、mailbox |
| packages/harness | 役割ごとの harness、extension、3つのループ |
| packages/sandbox | just-bash の軽い sandbox と、Agent Sandbox の重い sandbox |
| packages/policy | Cedar の信頼ポリシーと外への出力の確かめ |
| packages/connectors | Slack、GitHub、Sentry、CloudWatch、Outlook の取り込みと出力 |
| packages/adapters | EventBridge と SQS、NATS JetStream、S3 の裏の実装 |
| packages/mocks | 外部サービスの mock |
| operator | Agent の CRD と、それを読んで harness を動かす operator |
| deploy | EKS に置く manifest |
| terraform | AWS の基盤 |
| fixed-layer | 固定層の schema と雛形と例 |
| e2e | 偽物のモデルで Inner Loop と benchmark を通すテスト |

| 文書 | 中身 |
|---|---|
| [docs/tenets.md](docs/tenets.md) | formica の信条 |
| [docs/architecture.md](docs/architecture.md) | session、harness、sandbox の分け方と、EKS への載せ方 |
| [docs/loops.md](docs/loops.md) | Inner Loop、Outer Loop、Harness Improvement Loop と固定層 |
| [docs/agents.md](docs/agents.md) | エージェントの役割と、常駐する PM |
| [docs/harness.md](docs/harness.md) | Pi Durable の上に作り込む harness と、止まらない仕組み |
| [docs/events.md](docs/events.md) | イベントの取り込みと mock |
| [docs/trust.md](docs/trust.md) | 信頼ポリシー、外への出力、権限 |
| [docs/fixed-layer.md](docs/fixed-layer.md) | 固定層を書く形式と、検証に使う道具 |

リポジトリは private で、ライセンスは MIT です。
