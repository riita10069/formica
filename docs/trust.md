信頼ポリシーは最小限にします。既定では誰も信頼せず、信頼は人ごとに固定層の allowlist で与えます。チャンネルやリポジトリの単位では与えません。

| 送信元 | エージェントに渡すもの | 作れる task の候補 |
|---|---|---|
| allowlist の人。GitHub の login と Slack の user ID で指定する | 本文 | 機能、修正、調査、運用、文書、調整 |
| Sentry と CloudWatch | 種類、件数、ID。エラーメッセージとスタックトレースは引用として渡す | 修正、調査 |
| それ以外の人 | 件数と ID だけ | なし |

allowlist にない人の Issue も、allowlist の人がラベルを付けた時点で、信頼するイベントとして扱います。ラベルのイベントの送り手はラベルを付けた人で、信頼もその人で決めます。Issue と PR の題と本文は、書き込める人なら誰でも後から書き換えられ、webhook には書き換えた人が載らないので、作者の言葉として渡すのは立てたときだけです。開き直しや書き換えのイベントでは題と本文を渡しません。Sentry と CloudWatch はシステムなので候補を作れますが、エラーメッセージには利用者の入力が混ざることがあるので、指示ではなく引用として渡します。Outer Loop が読む反応も、この表に従います。

外への出力も最小限にします。tenets.md のとおり、formica は人間と同じように Issue を立て、Slack のスレッドで相談するので、その分だけは許します。

| 出力先 | formica がしてよいこと |
|---|---|
| GitHub | allowlist のリポジトリへの branch の push、PR の作成と merge、Issue の作成、自分の PR と元の Issue へのコメント |
| Slack | allowlist のチャンネルで、formica が関わったスレッドへの返信、相談のためのスレッドの作成、週に一度の進捗 |
| Outlook | 読むだけで、送らない |
| Sentry と CloudWatch | 読むだけ |

権限も役割ごとに最小限にします。

| 持ち主 | 持つ権限 |
|---|---|
| sandbox の Pod | なし。Pod Identity も ServiceAccount のトークンも持たない。egress は package registry の proxy だけ。proxy の名前を引く DNS は、VPC の DNS Firewall が決めた名前にしか答えない。評価の sandbox は DNS にも出ない |
| planner と builder | Bedrock の呼び出し |
| judge | Bedrock の呼び出しと holdout の読み取り |
| QA | Bedrock の呼び出しと holdout への追記。上書きと削除はできない |
| publisher | GitHub への push、PR の操作、Issue の作成。トークンは Secrets Manager にあり、harness 側のツールだけが使う |
| triage と PM | Bedrock の呼び出し、backlog の書き込み、Slack への投稿 |
| Outer の改善役 | planner と builder の設定に新しい版を足す |
| Meta の改善役 | formica のリポジトリへの PR |
| Terraform の apply role | 固定層への書き込み。どのループの role も assume できない |

builder は sandbox の中で作業しますが、push はしません。publisher が sandbox から git bundle を受け取り、harness 側で push します。GitHub のトークンが sandbox に入ることはありません。
