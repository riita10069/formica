formica はイベントで動きます。Slack、GitHub の Issue と PR、Sentry、CloudWatch、Outlook を常に見て、triage が task の候補を作り、PM がそれを Inner Loop に流します。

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
┌─ triage  常駐する Pi Durable の会話。小さいモデル ───────────────────────────────────┐
│ requestId に送信元のイベント ID を使い、同じイベントを二度処理しない                 │
│ Sentry のエラー、alarm、Slack の報告が同じ障害なら一つの候補にまとめる               │
│ 信頼ポリシーに従って、送信元ごとに作ってよい候補の種類を変える                       │
└──────────────────────────────────────────────────────────────────────────────────────┘
        │ task の候補
        ▼
┌─ PM  常駐する Pi Durable の会話 ─────────────────────────────────────────────────────┐
│ backlog に積んで順番を決め、WIP の上限の中で Inner Loop に渡す                       │
└──────────────────────────────────────────────────────────────────────────────────────┘
        │
        ▼
┌─ task  一件ずつが Pi Durable の durable task ────────────────────────────────────────┐
│ plan ─▶ build ─▶ judge ─▶ merge ─▶ report          ここが Inner Loop                 │
│ CI の結果や deploy の完了は signal で待つ。待つ間は Pod も sandbox も持たない        │
│ planner、builder、judge は task が所有する会話。task を止めれば全部止まる            │
└──────────────────────────────────────────────────────────────────────────────────────┘
        │
        ▼
  出力  mock-github への PR と merge、mock-slack のスレッドへの返信
```

いまは CloudWatch 以外の外部サービスには実際にはつなぎません。mock-slack、mock-github、mock-sentry、mock-outlook をクラスタの中で ClusterIP の Service として動かし、外には公開しません。どの mock も formica が使う API の範囲だけを本物と同じ形で返すので、本物につなぎ替えるときに connector のコードは変わりません。mock-github は git の置き場も兼ね、formica はここに branch を push して PR を作ります。mock には、テストとデモのためにイベントを差し込む API と、formica が書き込んだ内容を記録する仕組みを持たせます。ベンチマークもこの mock の上で流すので、Harness Improvement Loop は本物のサービスなしで formica 全体を試せます。

本物の GitHub と Sentry は webhook で受ける設計にします。webhook を受けるにはインターネットに公開した HTTPS の口が要るので、Terraform の変数 enable_public_webhooks を既定で false にし、既定では公開口を作りません。true にすると API Gateway と Lambda が作られ、Lambda が GitHub の X-Hub-Signature-256 や Sentry の署名を確かめ、通ったものだけを EventBridge に入れます。署名のない要求はバスに入る前に捨てます。Slack は Socket Mode で formica から外へつなぎ、Outlook は Graph の delta query で取りに行くので、どちらも公開口は要りません。

connector と inbox は EventBridge や SQS の API を直接呼ばず、formica の bus インターフェースを通します。いまの実装は EventBridge と SQS で、NATS JetStream に差し替えられるようにしておきます。イベントの本文は S3 に置き、バスと Pi Durable には参照だけを流します。Pi Durable の signal の値は task の記録に入るので、大きなものは参照で送るよう README に書かれています。EventBridge の archive には全部のイベントが残るので、過去のイベントの流れを新旧の formica に流し直して比べられます。Harness Improvement Loop の採用条件はこの再生を使います。
