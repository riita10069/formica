formica のエージェントは、どれも Pi Durable の会話として動きます。会話ごとにモデル、ツール、extension を変え、権限は役割ごとに分けた Deployment と IAM role で守ります。同じ Pod に役割を同居させると、ツールの設定でしか権限を分けられないからです。

| 役割 | 動き方 | やること | 書き換えるループ |
|---|---|---|---|
| triage | 常駐 | イベントの重複を除き、同じ障害のイベントをまとめ、task の候補を PM に送る | Harness Improvement Loop |
| PM | 常駐 | 次の機能を決めて spec を書き、Inner Loop に task を渡し、全体を調整する | 当面はなし |
| QA | 呼ばれたとき | spec と vision から scenario を書き、反応から回帰 scenario を作って holdout に足す | なし。固定層 |
| planner | task ごと | spec を実装の手順に分ける | Outer Loop |
| builder | task ごと | sandbox で実装し、ビルドとテストを回す | Outer Loop |
| judge | task ごと | 新しい sandbox で scenario を流し、satisfaction を出す | なし。固定層 |
| publisher | task ごと | builder の作業ツリーを push して PR を出し、CI を待って merge する。手順が決まっているのでモデルを呼ばない | なし |
| Outer の改善役 | 毎日 | 反応と session ログから planner と builder の設定を直す | Harness Improvement Loop |
| Meta の改善役 | 毎週 | formica のコードを直す PR を出す | Harness Improvement Loop。自分自身も含む |

PM は、人間の代わりに開発を回す役です。

```
┌─ 固定層  人間が書くのはここだけ ─────────────────────────────────────────────────────┐
│ vision       製品の目的、やらないこと、KPI                                           │
│ 規則         信頼ポリシー、予算、WIP の上限、各ループの採用条件                      │
│ 評価する側   QA と judge の prompt、rig、ベンチマークの spec と scenario             │
└──────────────────────────────────────────────────────────────────────────────────────┘
        │ 読むだけ。書き換えられない
        ▼
┌─ PM  常駐する Pi Durable の会話 ─────────────────────────────────────────────────────┐
│ 起きるとき   毎朝の計画、task の完了、triage からの候補、KPI の変化                  │
│ 見るもの     vision と KPI、Sentry と利用状況、backlog と各 task の進み具合          │
│ 決めること   次に作る機能を決めて spec を書き、triage の候補と一緒に積む             │
│ 渡すこと     WIP の上限の中で、spec、rig、予算を付けて Inner Loop に渡す             │
│ 調整すること 触る範囲が重なる task は順に流し、依存する task は merge を待つ         │
│              止まった task は分け直すか捨てる。週に一度 Slack に進捗を書く           │
│ できないこと コードを書くこと、scenario を読むこと、固定層と formica の変更          │
└──────────────────────────────────────────────────────────────────────────────────────┘
        │ spec
        ├────────▶ QA  spec と vision から scenario を書き、holdout に置く
        │                                                    │
        ▼                                                    ▼
  Inner Loop   planner ─▶ builder ◀─▶ sandbox ─▶ judge ◀── holdout
                             builder は holdout を読めない
```

PM は vision を読んで次に作る機能を決め、triage から来た候補と一緒に backlog に積み、WIP の上限の中で Inner Loop に渡します。全体の調整も PM の仕事で、触る範囲が重なる task は順に流し、依存する task には前の task の merge を待たせ、止まった task は分け直すか捨てます。コードは書きません。

PM に scenario を読ませないのは、PM が scenario の中身を spec に書くと builder に伝わってしまうからです。PM を当面どのループからも書き換えないのは、PM がどの機能を選んだかは satisfaction に表れず、KPI の変化が見えるまで週単位の時間がかかるからです。PM を Harness Improvement Loop の対象に入れるのは、その採用条件を固定層に決めてからにします。

Pi Durable の上では、PM は所有者のいない会話として動き続けます。毎朝の計画は sleepUntil で待つ task が起こし、triage からの候補と Inner Loop の task の完了は requestId 付きの submit で届くので、同じ知らせが二度入ることはありません。backlog は PM の会話の document にして history を rewindable にし、いつどの順番で積んだかを Outer と Meta があとから読めるようにします。

役割ごとに Deployment を分けるので、PM の Inner Loop の task と planner、builder、judge、publisher の会話は別の session にあります。Pi Durable の SubmissionSettled は一つの session の中でしか届かないため、session をまたぐ依頼と返事は Aurora の mailbox に書きます。依頼を受けた側は自分の会話に submit し、その SubmissionSettled を待ってから、依頼した task に RemoteSettled の signal を mailbox で返します。待つ側の task は signal を待って眠るので、返事が来るまで Pod も sandbox も持ちません。Inner Loop の task は自分が依頼した session を覚えていて、task を止めれば配下の会話と sandbox がまとめて止まります。
