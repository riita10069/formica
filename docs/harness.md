formica の harness は Pi Durable の上に自分で作り込みます。Pi Durable は harness を作るための枠組みで、そのままではコーディングエージェントとしての道具が足りません。目標は Oh My Pi と同じ水準の道具立てです。どの Agent がどの extension を使うかは、Agent の YAML に書きます。

Oh My Pi は Pi のコーディングエージェントを fork した MIT ライセンスの CLI で、hashline による編集、LSP、debugger、subagent、memory、優先度付きのレビューなどを備えています。ただし端末の中でエージェントと道具が同じ場所で動く作りなので、そのまま sandbox に入れると Agent-in-a-Sandbox に戻ります。formica は Oh My Pi を動かすのではなく、その道具の設計を Pi Durable の extension として作り直し、実行だけを sandbox に送ります。MIT なので、使えるコードは著作権表示を残して取り込みます。

| extension | 中身 | 実行する場所 | 元にするもの |
|---|---|---|---|
| coding | read、edit、write、grep、find。read は中身を要約して返し、edit は hashline で内容のハッシュを目印に書き換える。lock file や頭に DO NOT EDIT と書かれた生成されたファイルは書き換えさせず、元の定義を直して生成し直すよう返す | sandbox か just-bash | Pi Durable の CodingTools と Oh My Pi |
| lsp | 定義、参照、診断。書き込みのたびに診断を返す | sandbox で LSP サーバーを動かし、pi-env の openProcess で stdio をつなぐ | Oh My Pi |
| mcp | MCP サーバーの道具をツールとして出す | 認証情報が要らないものは sandbox、要るものは harness 側の proxy | pi-mcp |
| subagent | 調べものや要約を子の会話に任せ、親の context を空けておく。fields を渡せば、子はその欄を持つ一つの JSON の object で答え、形が違えば一度だけ答え直させる | harness | Pi Durable の subagent の作り方、Oh My Pi の task と structured subagent |
| memory | リポジトリごとに学んだことを残し、次の run で呼び出す | harness。Aurora の表に置く。task ごとの session は使い捨てなので、session の document には置かない | Oh My Pi の retain と recall |
| context | compress、decompress、search_context、acp_status | harness | billion-context の acp-kernel |
| review | 優先度と確信度を付けたレビューを子の会話で行い、judge に渡す前に自分で直す | harness | Oh My Pi の review |
| guard | Cedar の信頼ポリシーで、すべてのツール呼び出しを確かめる | harness の beforeTool hook | cedar-wasm |
| ralph | 止まらずに作業を続けさせる。同じ形の失敗が三度続けば戻すのをやめる | harness の hook と task | Ralph、Fabro の failure signature |
| rules | 固定層の rules/ の書き込みの決まり。edit と write が書こうとする中身が条件の正規表現に合えば、interrupt の決まりは書く前に止めて理由を返し、そうでない決まりは書いたあとの結果に注意を足す。閉じた PR で繰り返し指摘されたことを、prompt を書き直さずに一つの決まりにできる | harness の beforeTool と afterTool の hook。guard のあとに置く | Oh My Pi の TTSR |
| tenets | formica の tenets と製品の tenets を、どの役割にも system prompt の最初の節として入れる | harness | formica の tenets |
| prune | あとで丸ごと読み直したか書き換えたファイルの古い read の結果と、何も見つからなかった grep と find の結果を、新しい 160000 文字の結果の外にあるものだけ request から外す。範囲を決めた read は、ほかの範囲を読んでも外さない。外す切れ目は 20000 文字ずつしか進めず、切れ目の前の結果は切れ目の前の messages だけで決めるので、切れ目が進むまで request の頭は変わらない。会話の記録は変えない | harness の beforeRequest の hook。モデルは呼ばない | Oh My Pi の pruning と read-supersede |
| steady | 自律して動く決まりを入れ、大きすぎる結果を切り、同じ呼び出しや同じ失敗の繰り返しと、予告したまま止まった run に割り込む | harness の section と hook | Oh My Pi、OpenHands の stuck detector |
| todo | 三つ以上の手順を書き出させ、残りがあるうちは終わらせない | harness の tool と hook | Oh My Pi の todo |
| web | web_search と web_fetch。web の proxy を通し、固定層が許したサイトだけを読む | harness と web の proxy | AgentCore Web Search、AgentCore Browser |
| browser | builder と judge が、起動した製品を sandbox の Chromium で開き、番号の付いた要素を押し、入力し、スクショを撮る。スクショは画像として見せ、console の誤りと落ちた要求も返す。record_exploration で charter の結果を残す | sandbox の browserd | Playwright、Devin のブラウザでの確かめ |

エージェントの深いところの設定は、すべて Agent の YAML に書きます。書かなかった欄は、formica が役割ごとに確かめて選んだ既定になり、何も書かない Agent が一番強く動きます。YAML に書くのは、既定から変えたいところだけです。モデルが進化して要る skill や extension が変われば、YAML を書き換えて付けたり外したりします。formica のコードは書き換えません。

| Agent の欄 | 決めること | 書かなかったとき |
|---|---|---|
| model、smallModel | 役割の会話のモデルと、要約や下調べに使う軽いモデル | model は Bedrock の global.anthropic.claude-opus-5-5。deploy の Agent は smallModel に global.anthropic.claude-haiku-5-5 を書き、変更の見直しと下調べの subagent を Haiku で動かして、Opus の TPM の枠を役割の会話に残す。smallModel を書かなければ、要約や下調べも model で動く。固定層の scaling.models には両方のモデルの上限を書く |
| thinkingLevel | 考える深さ | コードを書き、計画を立て、採点し、改善を選ぶ役割は深く、受け付けと scenario 書きは浅く |
| extensions | 上の表の extension のうち、入れるもの。役割のコードに無い coding、todo、provision、browser、review、subagent、context も、書けばその役割のどの会話にも足す。ralph と memory は builder の run と覚え書きの置き場に、web は proxy と token の配り方に結び付き、lsp と memory は Meta が自動で merge できる builder だけのコードなので、入れられない役割に書くと harness は起動しない。provision と browser は重い sandbox が要るので、FORMICA_SANDBOX の無い役割に書いても起動しない。どの道具をどの役割が呼べるかは固定層の信頼ポリシーが決め、YAML は広げられない。足した extension の道具をどれも許さない役割では、会話を開かない | 役割の既定のすべて。guard、tenets、steady、返事の task は選ばなくても入る |
| skills | system prompt に入れる skill。名前だけならイメージの skills/ の skill、configMap なら Agent と同じ namespace の ConfigMap の SKILL.md | builder と meta に karpathy-guidelines。空の list を書けば skill を入れない |
| maxTurns | 会話ごとの turn の上限 | 会話ごとの既定。builder の一件の run は 120、meta の作業は 200 |
| harness | Pi Durable の Harness の設定。retries、compactionReserveTokens、cacheRetention | 試し直しは 3 回、要約で残す token は 8192、prompt cache は long |
| extensionSettings | extension の中の設定。prune の protectedChars と batchChars、steady の maxResultChars と repeatLimit と errorStreakLimit、todo の nudgeLimit、ralph の maxContinues | prune は 160000 と 20000、steady は 40000 と 3 と 4、todo は 3、ralph は 6。ralph の maxContinues は Outer が採った設定の版があればそちらを使い、YAML の値は版が無いときの既定になる。その extension が入らない役割に書いた設定は、黙って捨てずに起動で断る |
| contextWindow | context の大きさ | 200000 token |
| lsp、mcp | sandbox の LSP サーバーと MCP サーバー。MCP は mcp の extension を、LSP は builder の lsp の extension を選んだときだけ使うので、使われない宣言を書いた YAML では起動しない | 入れない |
| sandbox | 重い sandbox の雛形と、眠らせるまでの時間 | builder、judge、Meta の作業の session は node の雛形で重い sandbox を取り、ほかの役割は取らない |
| capacity、replicas | 一つの Pod の同時の session と Pod の数の幅 | 同時に 8、KEDA が仕事の量で決める。bus の SQS を読んで外の知らせを配る triage は 1 から 10、ほかの役割は 0 から 10 |
| image | 役割の Pod のイメージ | operator が受けた今の版のイメージ。holdout を読む qa と judge は固定層から作る evaluator のイメージ、ほかの役割は harness のイメージ |
| env、secretNames | 役割の Pod の環境変数と、つなぐ Secret | 環境変数は instance が役割ごとに置く formica-role-<役割> の ConfigMap から読み、env は同じ名前の値を上書きする。Secret は役割のデータベースの利用者、役割の GitHub App、triage と PM には Slack |
| schedules | 定期実行の cron と、回ごとに頼む仕事の種類。種類は今は patrol だけで、依頼の文は formica のコードが決める。YAML に書いた人の文章を役割の会話に入れる経路は作らず、人が頼む中身は GitHub と Slack に書く | 入れない |

skill は Outer Loop の設定の版の skill より前に置きます。同じ名前の skill を Outer Loop の設定の版が持てば、反応から書き直したその版のほうを使います。skill の名前を間違えたり、ConfigMap が無かったりすると、harness は起動しません。名前を間違えた YAML で、skill の無い役割が黙って動くことはありません。

MCP は Managed Agents の vault と proxy の形に合わせます。認証情報が要る MCP サーバーは harness 側の proxy の後ろで動かし、トークンは Secrets Manager から proxy だけが取り出します。pi-mcp には、別の場所で起動したプログラムとパイプでつなぐ stdio の transport があるので、sandbox の中の MCP サーバーとは pi-env の openProcess でつなぎます。MCP の道具も guard を通ります。

長い context には、billion-context の圧縮の核である acp-kernel を使います。billion-context は、モデルが自分で compress と decompress を呼び、使い終わった範囲を要約に畳む仕組みで、畳んだ範囲は後から元に戻せます。billion-context 本体はエージェントとモデルの間に入る proxy で、Anthropic と OpenAI の通信を書き換える作りです。README に Bedrock の記述は見当たらないので、formica は proxy を使わず、依存のない acp-kernel を extension に組み込みます。Pi Durable の beforeRequest hook で畳んだ範囲を要約に置き換え、元の発言は storage に残るので、decompress は Aurora から読み戻します。Pi Durable の compaction と二重に圧縮しないよう、compaction は context があふれそうなときの最後の手段にだけ使います。acp-kernel と billion-context は、どちらも LICENSE が MIT です。

どの役割も一本の会話を何か月も続けるので acp-kernel で畳み続けます。builder は、Issue を一つ引き受けるたびに、次に書く Ralph の形で、一件ごとに新しい context から始めます。

Ralph は Geoffrey Huntley が 2025-07-14 に書いた手法で、いちばん素朴な形は while :; do cat PROMPT.md | claude-code ; done という bash のループです。毎回新しい context で同じ prompt を読ませ、状態は fix_plan.md や AGENT.md や git に置き、一回のループでは一番大事な一件だけを片付けます。formica ではこのループを、builder が自分の会話の中で動かす Pi Durable の durable task として作ります。ほかの役割から呼ばれて始まるのではなく、builder が GitHub で Issue を引き受けたときに自分で始めます。

```
┌─ builder の Ralph の task  Pi Durable の durable task ──────────────────────────────┐
│                                                                                     │
│ plan の document から次の一件を取る ◀─────────────────────────────────────┐         │
│      │                                                                    │         │
│      ▼                                                                    │         │
│ builder の run  新しい context と、前の run の handoff の覚え書きで始める │         │
│      │ 終わったと答えようとする                                           │         │
│      ▼                                                                    │         │
│ onYield の hook  テスト、型検査、動作確認の手順を確かめる                 │         │
│      │ 残っていれば continue で builder の run に戻す                     │         │
│      ▼                                                                    │         │
│ afterRun の hook  手順まで通れば commit して tag を打ち、plan を更新 ─────┘         │
│      │ plan が空になった                                                            │
│      ▼                                                                              │
│ PR を出して judge に印で頼む。changes requested なら講評を plan に足して戻る  │
│                                                                                     │
└─────────────────────────────────────────────────────────────────────────────────────┘
  止める条件は task の予算と回数の上限だけ。超えたら Issue の formica:held を外し、理由を Issue に書く
  何回続けても plan が進まなければ、Issue にそう書いて planner と PM が見直せるようにする
```

止めるかどうかはモデルに決めさせません。builder が終わったと答えても、onYield の hook がテストと型検査に加えて、起動した製品で固定層の rig の動作確認の手順を流し、残っていれば continue で run に戻します。afterRun の hook は編集のあとに同じ確かめを流し、動作確認の手順まで通ったら commit して tag を打ちます。builder の責務は、テストが通るところではなく、実際に動くものを仕上げるところまでです。最後に止めるのは judge の最終確認で、judge が PR に changes requested を付けると、builder はその講評を plan に足してループを続けます。

builder と judge が確かめるのは、コードではなく動いている製品です。sandbox の中身は製品ごとに固定層の rig で注入し、formica の本体は作るものの種類を知りません。rig が決めるのは次のとおりです。

| rig の欄 | 何に使うか |
|---|---|
| pool | sandbox を取る雛形の名前。製品の toolchain、ブラウザ、DB のような部品を入れたイメージを、instance が SandboxTemplate と SandboxWarmPool で用意する |
| setup | 新しい sandbox で一度だけ流す、依存を入れる command |
| env | 製品と周りの部品に渡す環境変数。sandbox には秘密を入れないので、使い捨ての値だけを書く |
| services | 製品より先に起動する周りの部品。DB、queue、外部サービスの twin。動いていれば起動し直さない |
| checks | level の unit は単体テストと型検査で、周りの部品を待たずに先に流し、すぐに結果を返す。integration は結合テストで、services を起動してから本物の部品や twin につないで流す。一つの確かめは timeoutSeconds で、書かなければ六百秒で止める |
| files | 固定層の playbooks/<owner>__<repo>/ から sandbox の FORMICA_PLAYBOOK に置く script、twin、データ、手作業のテストの手順書。毎回置き直し、builder が書き換えても固定層の中身に戻る |
| launch | 製品を起動する command と、起動し終えたことを確かめる ready。コードが変わるたびに起動し直す |
| probes | 製品の入り口。CLI と script は exec で、command の {0}、{1} にその位置の引数を、{*} に残りの引数を一つずつ引用して入れる。API は http で、メソッドと本文も送る。Web アプリの画面は browser で、sandbox のブラウザで開いて操作する。probe ごとに timeoutSeconds を書ける |
| playbook | probe で流す端から端までの手順と、あるべき結果。browser の手順は操作を並べ、終わりにスクショを撮って証拠に残し、noConsoleErrors で console の誤りと落ちた要求を落ちとする |
| explore | 探索のテストと手作業のテストの charter。何を確かめるか、どんな崩れを落ちとするか、手順書の file を書く。builder と judge がブラウザで歩き、record_exploration でスクショと一緒に記録する |

builder は作業の途中で verify の道具を何度でも呼び、checks で単体テストの結果を、launch と playbook で製品を周りの部品ごと起動して端から端まで動かした結果を、その場で受け取ります。onYield と afterRun の hook も同じものを流すので、verify が通らないうちは終われず、commit もされません。judge は自分の新しい sandbox で同じ rig から起動し直し、playbook と holdout の scenario の両方で確かめ、charter も自分でブラウザで歩きます。最後に書き換えたあとに通ったと記録されていない charter が残るうちは、builder は終われず、judge は承認しません。charter は利用者の道のりを端から端まで歩くので、builder が門にするのは plan の最後の件だけです。途中の件では、後の件で作る画面にまだ届かないからです。確かめも ready も probe も sandbox の中で時間の上限を付けて流すので、答えない製品があっても verify と最終確認は落ちとして返り、止まったままにはなりません。

Huntley が挙げた失敗には、次のように手を打ちます。

| Ralph で起きること | formica の対策 |
|---|---|
| まだ無いと思い込んで、同じものを二度作る | grep ではなく lsp で定義と参照を確かめる |
| 仮置きの実装で済ませる | review の子の会話と judge が見つけ、plan に戻す |
| コンパイルエラーの大量の出力で context が埋まる | ツールの出力を切り詰め、使い終わった範囲は compress で畳む |
| 起きたらビルドが壊れている | 最後に通った tag に戻してからやり直す |
| plan が古くなって迷走する | 何回続けても進まなければ、Issue にそう書いて formica:held を外し、planner と PM が Issue を見て plan を作り直すか分け直す |
| プロセスが落ちる、モデルの呼び出しが失敗する | Pi Durable の resume と retry に任せる。afterFailedRun を continue にして、失敗した run の後ろに入力が溜まったままにしない |

止まらない仕組みは、止まらないままお金を使い続ける仕組みでもあります。task ごとの予算と回数の上限を固定層に置き、超えたら task を PM に戻します。信頼された人は、Issue に `<!-- formica:scope -->` で始まるコメントを書いて、変更の範囲を狭められます。judge はその決め事を依頼で受け取り、決め事が範囲から外す scenario だけを満足度の数から外します。holdout の scenario は人も読めないので、範囲を変える道はこの決め事です。予算は試みごとに数え直します。新しい試みになるのは、PM が改善を待たせたときと、信頼された人が `<!-- formica:harness-improved -->` で始まるコメントを Issue に書いたときです。固定層や harness の不具合で予算を使い切った Issue は、人がそれを直したあとにこのコメントを書けば、分けずに作り直させられます。

本番の task が使ったお金は、builder の session の Pi Durable の usage の記録から足します。builder の session の記録は builder の process が書き、その process では Meta が自動で merge できるコードが動くので、この値は builder の申告です。builder のコードが少なく書けば、task の予算では止まりません。それでも止まらずに使い続けないのは、使いすぎを止める上限を、builder の書けない GitHub の記録と、builder の外の process で持つからです。judge は同じ PR に付けた changes requested の回数を GitHub から数え、上限に達した PR はもう採点せず、そのことをレビューに書きます。PM は builder の PR の head が、二十四時間と、固定層の run の上限の数だけ机の期限いっぱいに回る長さの長いほうのあいだ動かない Issue を見つけ、担当を外して理由を書きます。judge が人の Code Owner に回した PR は、人が答えるまで待ち、答えたあとの最初の見回りから数え直します。builder の worker は、担当を外された Issue と閉じた Issue の作業の session に止める知らせを送ります。builder のコードを変える候補は、Meta の評価で Bedrock が AWS の側で書いた呼び出しの記録から費用を数えられ、予算の 1.25 倍を越えて使えば採られません。今の版より多く使っても、同じ予算の中で satisfaction を上げれば採られます。本番の task ごとの費用を AWS の側の記録で数えるには、呼び出しの記録を task に結び付ける印を builder の手の届かないところで付ける必要があり、記録には prompt の本文も入るので PM に読ませる範囲も広がります。そのため今は、task の予算は協調する builder のための目安とし、使いすぎを止める上限は回数と時間で持つことにしています。

Huntley は、Ralph が悪いことをするたびに指示を足して調整すると書いています。原文は "Each time Ralph does something bad, Ralph gets tuned - like a guitar." です。formica では、この調整を Outer Loop が自動で行います。
