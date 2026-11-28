formica はイベントで動きます。Slack、GitHub の Issue と PR、Sentry、CloudWatch、Outlook を常に見て、人間が通知を受けるのと同じく、それに関わる役割の会話に知らせとして届けます。何をするかは、知らせを受けた役割が GitHub を読み直して自分で決めます。

```
┌─ 取り込み  いまは CloudWatch 以外すべて mock ────────────────────────────────────────┐
│ Slack       mock-slack。Socket Mode と同じ形でイベントを流す                         │
│ GitHub      mock-github。webhook と同じ形で送り、署名も付ける。git の置き場も兼ねる  │
│ Sentry      mock-sentry。webhook と同じ形で送り、署名も付ける                        │
│ Outlook     mock-outlook。Graph の delta query と同じ形で返す                        │
│ CloudWatch  本物。alarm の状態変化が EventBridge に届く                              │
└──────────────────────────────────────────────────────────────────────────────────────┘
        │ connector が形をそろえ、ルールで間引き、本文は S3 に置く
        ▼
  EventBridge の formica バス ──▶ SQS ──▶ inbox
        │ archive に全部残るので、過去のイベントの流れをあとから再生できる
        ▼
┌─ inbox  知らせを届ける ──────────────────────────────────────────────────────────────┐
│ GitHub の動きは、それに関わる役割の会話に、本文を載せない知らせとして届ける          │
│ 役割は自分の発言の知らせを受けない。requestId で同じ知らせは一度しか入らない         │
│ Sentry、CloudWatch、Slack、GitHub の security の alert は triage に、KPI の alarm は PM │
│ に渡す                                                                               │
└──────────────────────────────────────────────────────────────────────────────────────┘
        │ 知らせ。届かなくても、どの役割も十五分ごとに GitHub を見回る
        ▼
┌─ 役割の会話  どれも常駐する Pi Durable の会話で、自分の GitHub App で書く ───────────┐
│ triage   Issue と障害を受けて formica:triaged を付ける。障害からは Issue を立てる    │
│ PM       spec をコメントし、WIP の上限の中で formica:ready を付ける                  │
│ planner  plan をコメントし、formica:planned を付ける                                 │
│ QA       scenario を holdout に書き、formica:scenarios を付ける                      │
│ builder  担当を名乗って PR を出し、judge にレビューを頼み、auto-merge を付ける       │
│ judge    新しい sandbox で scenario を流し、approve か changes requested を付ける    │
└──────────────────────────────────────────────────────────────────────────────────────┘
        │ 重い作業は、同じ役割の作業の session に頼み、返事を signal で待つ
        ▼
┌─ 作業の session  頼んだ task だけが持ち、task が終われば止まる ──────────────────────┐
│ planner と builder と judge と QA の作業は sandbox で動く                            │
│ 待つ間は Pod も sandbox も持たない                                                   │
└──────────────────────────────────────────────────────────────────────────────────────┘
        │
        ▼
  出力  mock-github への Issue、コメント、ラベル、PR とレビュー。merge は ruleset の条件がそろったときに GitHub が行う。
        mock-slack のスレッドへの返信
```

いまは CloudWatch 以外の外部サービスには実際にはつなぎません。mock-slack、mock-github、mock-sentry、mock-outlook をクラスタの中で ClusterIP の Service として動かし、外には公開しません。どの mock も formica が使う API の範囲だけを本物と同じ形で返すので、本物につなぎ替えるときに connector のコードは変わりません。mock-github は git の置き場も兼ね、formica はここに branch を push して PR を作ります。mock には、テストとデモのためにイベントを差し込む API と、formica が書き込んだ内容を記録する仕組みを持たせます。ベンチマークもこの mock の上で流すので、Harness Improvement Loop は本物のサービスなしで formica 全体を試せます。

GitHub の Dependabot、code scanning、secret scanning の alert も webhook で受けます。connector は、開いた alert とまた出た alert だけを、Sentry の障害と同じく triage に渡します。本文は alert の決まった欄から severity、package か rule、場所を書き、漏れた秘密の値は書きません。同じ alert のイベントは同じ障害の鍵にするので、triage は一つの Issue にまとめます。修正と調査の候補を作れるのは、Dependabot の alert と、既定のブランチで見つかった code scanning の alert です。ほかのブランチの code scanning の alert は受けません。secret scanning の alert は、allowlist にない人も書けるコメントから出ることがあり、webhook には場所が載らないので、候補を作れない github のシステムとして渡します。code scanning の webhook には rule の severity しか載らないので、本文にもそう書きます。formica の App には、この三つの alert を読むだけの権限を与えます。

本物の GitHub と Sentry は webhook で受ける設計にします。webhook を受けるにはインターネットに公開した HTTPS の口が要るので、Terraform の変数 enable_public_webhooks を既定で false にし、既定では公開口を作りません。true にすると API Gateway と Lambda が作られます。どの route も、webhook の URL の key を Secrets Manager の url-key と比べる authorizer を通るので、key の無い要求は Lambda まで届きません。GitHub と Sentry は SigV4 で署名できないため、URL に載せた鍵で確かめます。そのうえで Lambda が GitHub の X-Hub-Signature-256 や Sentry の署名を確かめ、通ったものだけを EventBridge に入れます。署名のない要求はバスに入る前に捨てます。Slack は Socket Mode で formica から外へつなぎ、Outlook は Graph の delta query で取りに行くので、どちらも公開口は要りません。

connector と inbox は EventBridge や SQS の API を直接呼ばず、formica の bus インターフェースを通します。いまの実装は EventBridge と SQS で、NATS JetStream に差し替えられるようにしておきます。イベントの本文は S3 に置き、バスと Pi Durable には参照だけを流します。Pi Durable の signal の値は task の記録に入るので、大きなものは参照で送るよう README に書かれています。EventBridge の archive には全部のイベントが残るので、過去のイベントの流れを新旧の formica に流し直して比べられます。Harness Improvement Loop の採用条件はこの再生を使います。
