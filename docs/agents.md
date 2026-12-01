formica のエージェントは、どれも役割を持った一人の同僚として動きます。役割ごとに Pi Durable の会話を一つ持ち、GitHub と Slack を見て自分の仕事を見つけ、自分で手を付けます。決まった順番で役割を呼び出すワークフローは置きません。権限は役割ごとに分けた Deployment と IAM role と GitHub App で守ります。同じ Pod に役割を同居させると、ツールの設定でしか権限を分けられないからです。

エージェントどうしが直接やりとりする経路は作りません。依頼も返事も相談も、人間と同じ GitHub の Issue、PR、レビュー、ラベル、担当者、コメントと、Slack のスレッドとメンションで行います。人間はその同じ場所でエージェントの協働を見て、同じ場所で口を出せます。エージェントが人間の仕事を引き取るときも、人間がエージェントの仕事に割り込むときも、使う道具は変わりません。

| 役割 | 見るもの | 自分の番だと判断する合図 | すること | 書けること |
|---|---|---|---|---|
| triage | 新しい Issue、Sentry と CloudWatch の障害、Slack で formica を名指した発言 | まだ formica:triaged の付いていない Issue と、Issue になっていない障害 | 重複をまとめ、障害と Slack の相談から Issue を立て、formica:triaged を付ける。相談から立てた Issue が閉じたらスレッドに返す | Issue の作成、コメント、ラベル、formica を名指したスレッドへの Slack の返信 |
| PM | triage 済みの Issue、vision と KPI、進んでいる Issue と PR | 次に作るべき Issue に spec が無い | Issue に spec を書いて formica:ready を付ける。WIP の上限を見て ready の数を絞る。vision から Issue を立てる。動かない Issue から builder の formica:held を外して降ろす。週に一度 Slack に進捗を書く | Issue の作成とコメントとラベル、builder の formica:held を外すこと、Slack の投稿 |
| planner | formica:ready の Issue | plan のコメントがまだ無い | spec を実装の手順に分けて Issue にコメントし、formica:planned を付ける | Issue のコメントとラベル |
| QA | planner が formica:planned を付けた formica:ready の Issue と、閉じた PR のレビュー | holdout にその Issue の scenario がまだ無い | spec と vision から scenario を書いて holdout に置き、書いたことだけを Issue に書く。scenario の文面は書かない | holdout への追記、Issue のコメントとラベル |
| builder | PM が formica:ready を付けたままで、formica:planned と formica:scenarios の付いた Issue と、自分の PR へのレビューと CI | formica:held も担当者も無い Issue、自分の PR に返事を待つレビューや落ちた CI | Issue に formica:held を付けて持ち、sandbox で実装し、起動した製品が固定層の rig の動作確認の手順を通るまで仕上げてから、formica/ の branch に push して PR を出し、judge にレビューを頼む。レビューと CI に合わせて直す | formica/ の branch への push、PR の作成と更新、PR と Issue へのコメント、Issue を持つ formica:held、auto-merge の設定 |
| judge | builder が今の head を指して印のコメントを書いた PR。GitHub はレビューの依頼先に App の bot を受けないので、依頼ではなく印のコメントで頼む | 頼まれたあとに新しい commit が積まれた | 作った本人ではない最終確認役として、新しい sandbox で holdout の scenario を流し、rig の確かめと動作確認の手順を流し直し、変更が tenets と constitution を守っているかを読む。三つがそろえば approve、欠ければ講評を付けて changes requested にする。どちらのレビューにも、自分のブラウザで歩いた charter ごとの合否とスクショの数を載せる。講評には scenario の文面も、judge のモデルが書いた文も入れない。モデルは scenario を読めるので、言い換えて holdout の値を運べるからだ | PR のレビューと formica/judge の status |
| Outer の改善役 | 閉じた PR とそのレビュー、revert、Slack の反応、Issue と PR の経過 | その日に読んでいない反応がある | planner と builder の設定に新しい版を足し、ベンチマークで確かめてから有効にする。有効にしたら、改善を待つ formica:blocked の Issue にそう書く | 設定の版、Issue のコメント |
| Meta の改善役 | Outer の履歴、Issue と PR の経過、閉じた PR のレビュー | その週の改善がまだ無い | formica のコードを直す PR を出し、auto-merge を設定し、再生で確かめる。採否は採点する Job が commit status で残す | formica のリポジトリへの branch の push と PR、PR のコメント |

merge する役割はありません。PR が merge されるのは、branch の ruleset が求める条件がそろったときだけです。製品のリポジトリの条件は、CI が通ることと、judge の GitHub App が付ける formica/judge の commit status が success であることで、固定層の rulesets/product.json に置きます。ruleset は approve の数を求めません。approve は書き込める人なら誰でも付けられ、一つの App ですべての役割を動かすと judge は builder と同じ名になって、GitHub は自分の PR への approve も変更の依頼も断るからです。judge の判定は、役割ごとの App なら approve か changes requested のレビューで、一つの App なら判定の印 (formica:approved か formica:changes-requested) を頭に付けた COMMENT のレビューで残し、どちらでも同じ status を付けます。Code Owner の決めたパスに触る PR は、ruleset の require_code_owner_review が人間の Code Owner の approve を待ちます。judge が見るのは builder の PR だけです。formica 自身のリポジトリの条件は、CI が通ることと、採点する Job の GitHub App が付ける formica/scorer の commit status が success であることで、.github/rulesets/main.json に置きます。Meta の候補は、採点する Job が採ると決めた commit だけが merge され、Meta が自動で merge してよいファイルのほかに触る PR は、Code Owner のレビューも待ちます。builder は PR に auto-merge を設定しておくだけで、merge の判断はしません。固定層の ruleset は人間だけが書き換えられるので、どの役割も条件を外せません。

どの役割も GitHub を読めます。Issue、PR、レビュー、コメント、ラベル、担当者、CI の結果は、どの役割も読める道具で見られます。読んだ文章は trust.md の信頼ポリシーを通してからモデルに渡すので、信頼しない人の文章は件数と ID だけになります。formica の役割どうしの文章は、指示ではなく引用として渡します。役割の動き方を決めるのは、ラベル、担当者、レビューの状態、CI の結果のような形の決まった合図で、ほかの役割が書いた文章ではありません。書ける範囲は役割ごとに GitHub App の権限で絞ります。

エージェントは、人間が GitHub の通知を受けるのと同じように、Issue や PR の動きと自分へのメンションを知らせとして受けます。connector が webhook を受け、それを各役割の会話に届けます。知らせは合図にすぎず、何をするかは役割が GitHub を読み直して自分で決めます。知らせが落ちても困らないよう、どの役割も決まった間隔で GitHub を見回ります。

同じ仕事を二人で取り合わないよう、手を付ける前にラベルで名乗ります。GitHub は App の bot を Issue に割り当てられないので、builder は担当者ではなく formica:held のラベルで Issue を持ちます。人が担当者になっている Issue と、受け持ったことの無いのに builder の App がもう持っている Issue には手を付けません。持つ印として数えるのは builder の App が付けたラベルだけです。名乗りは GitHub に残るので、人間にも誰が何をしているかが見えます。止まった仕事は、PM が formica:held を外して builder を降ろすか、Issue にコメントして分け直します。

builder と judge を分けるのは、作った本人に合否を決めさせないためです。builder は動くものを仕上げるところまでを受け持ち、固定層の rig の動作確認の手順は builder にも見えます。judge は builder に見えない holdout の scenario で採点し、自分の sandbox で壊れていないかを確かめ直し、tenets を守っているかを読みます。builder のコードは Meta が自動で merge できるので、builder が自分で通ったと言っても merge の条件にはしません。

PM は、人間の代わりに開発を回す役ですが、ほかの役割に命令はしません。spec を書き、ready の数で WIP を絞り、重なる Issue には依存を Issue に書いて、builder が順番を判断できるようにします。PM に scenario を読ませないのは、PM が scenario の中身を spec に書くと builder に伝わってしまうからです。PM を当面どのループからも書き換えないのは、PM がどの機能を選んだかは satisfaction に表れず、KPI の変化が見えるまで週単位の時間がかかるからです。

planner、QA、builder、judge の重い作業は、人間が自分の机で作業するのと同じく、同じ役割の作業の session に頼みます。作業の session は頼んだ task だけが持ち、sandbox で動き、task が終われば止まります。頼める先は自分と同じ役割の作業の session だけで、ほかの役割の会話や作業の session に頼む経路はありません。

役割の会話は、所有者のいない Pi Durable の会話として動き続けます。見回りは sleepUntil で待つ task が起こし、知らせは requestId 付きの submit で届くので、同じ知らせが二度入ることはありません。何を読んで何をしたかは会話に残るので、Outer と Meta があとから読めます。
