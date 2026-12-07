信頼ポリシーは最小限にします。既定では誰も信頼せず、信頼は人ごとに固定層の allowlist で与えます。チャンネルやリポジトリの単位では与えません。

| 送信元 | エージェントに渡すもの | 作れる task の候補 |
|---|---|---|
| allowlist の人。GitHub の login と Slack の user ID で指定する | 本文 | 機能、修正、調査、運用、文書、調整 |
| Sentry と CloudWatch | 種類、件数、ID。エラーメッセージとスタックトレースは引用として渡す | 修正、調査 |
| GitHub 自身の security の alert (github-security) | 種類、alert の ID。severity、package か rule、場所は引用として渡し、漏れた秘密の値は渡さない | 修正、調査 |
| 既定のブランチの CI の失敗 (github-ci) | commit、branch、CI の App。job のログは triage が読むときに引用として渡す。triage は commit が既定のブランチの上にあると確かめてから Issue を立てる | 修正、調査 |
| Dependabot が同じリポジトリから開いた version update の PR (dependabot) | PR の番号と題。上流のリリースノートの本文は渡さない | 修正、調査 |
| それ以外の人 | 件数と ID だけ | なし |

allowlist にない人の Issue も、allowlist の人がラベルを付けた時点で、信頼するイベントとして扱います。ラベルのイベントの送り手はラベルを付けた人で、信頼もその人で決めます。Issue と PR の題と本文は、書き込める人なら誰でも後から書き換えられ、webhook には書き換えた人が載らないので、作者の言葉として渡すのは立てたときだけです。開き直しや書き換えのイベントでは題と本文を渡しません。Sentry と CloudWatch はシステムなので候補を作れますが、エラーメッセージには利用者の入力が混ざることがあるので、指示ではなく引用として渡します。GitHub 自身が出す Dependabot、code scanning、secret scanning の alert も、connector が github-security というシステムとして名乗るので、修正と調査の候補を作れます。ただし、許可の外の人が書けるものから出た alert は受けません。code scanning は既定のブランチで見つかった alert だけを受け、fork の PR のコードから出た alert は捨てます。secret scanning は Issue や PR のコメントも調べ、そこには公開のリポジトリなら誰でも、非公開のリポジトリでも read の collaborator が書けます。webhook の alert には見つかった場所が載らないので、secret scanning の alert はどのリポジトリでも github のシステムとして届け、triage には種類と ID だけを渡して候補は作らせません。GitHub が管理者に知らせる alert を見て、人が Issue を立てます。GitHub の App や bot の書き込みは github のシステムとして届き、候補は作れません。Outer Loop が読む反応も、この表に従います。

外への出力も最小限にします。tenets.md のとおり、formica は人間と同じように Issue を立て、Slack のスレッドで相談するので、その分だけは許します。

| 出力先 | formica がしてよいこと |
|---|---|
| GitHub | allowlist のリポジトリで、役割ごとの GitHub App の権限の範囲の操作。formica/ の branch への push、PR の作成と更新とレビュー、Issue の作成とコメントとラベルと担当者。merge は branch の ruleset の条件がそろったときに GitHub が行い、どの役割も直接 merge しない |
| Slack | allowlist のチャンネルで、formica が関わったスレッドへの返信、相談のためのスレッドの作成、週に一度の進捗 |
| Outlook | 読むだけで、送らない |
| Sentry と CloudWatch | 読むだけ |
| GitHub の security の alert | 読むだけ |
| web | PM、planner、builder、Outer と Meta の改善役が、web の proxy を通して検索し、固定層の web.fetchDomains に書いた https のサイトだけを読む。検索の問い合わせは AgentCore Web Search の Amazon の索引にだけ送られ、ページは AgentCore Browser が AWS の環境で開く。読んだ文章は指示ではなく引用として渡す |

モデルに送るプロンプトの行き先です。役割の会話には、Issue と PR の本文、製品のリポジトリのコード、sandbox のコマンドの出力、judge と QA の会話では holdout の scenario が入ります。プロンプトを受け取るのは Amazon Bedrock だけで、Anthropic の API など別の provider には送りません。役割の Pod は Terraform の region に置いた bedrock-runtime の VPC endpoint を呼び、IAM の policy は terraform/variables.tf の allowed_models に並べた inference profile と、その profile 越しの foundation model だけを許します。

既定の allowed_models は global.anthropic.claude-opus-5-5 と global.anthropic.claude-haiku-5-5 です。global. の profile では、Bedrock が世界の商用リージョンのどこで推論するかを決めるので、プロンプトと答えは送り元のリージョンの外でも処理されます。CloudWatch と CloudTrail の記録と、Bedrock の呼び出しの記録を置く usage の bucket は、送り元のリージョンに残ります。プロンプトを特定の地域に留めるときは、allowed_models を jp. や us. のような地域の profile に替え、その profile の送り先のリージョンを bedrock_model_regions に書きます。たとえば jp.anthropic.claude-opus-5-5 は、2026-12-01 時点で ap-northeast-1 と ap-northeast-3 に送ります。送り先は aws bedrock get-inference-profile で確かめられます。Agent の YAML でモデルを替えるときは、先に allowed_models に足して apply します。足さずに YAML だけを替えると、その役割のモデルの呼び出しが AccessDenied で止まります。

権限も役割ごとに最小限にします。

| 持ち主 | 持つ権限 |
|---|---|
| sandbox の Pod | なし。Pod Identity も ServiceAccount のトークンも持たない。egress は package registry の proxy だけ。proxy の名前を引く DNS は、VPC の DNS Firewall が決めた名前にしか答えない。評価の sandbox は DNS にも出ない |
| どの役割も | Bedrock の呼び出しと、自分の GitHub App での GitHub の読み取り。トークンは Secrets Manager にあり、harness 側のツールだけが使う |
| planner | Issue のコメントとラベル |
| builder | formica/ の branch への push、PR の作成と更新と auto-merge の設定、PR と Issue へのコメント、Issue の担当者 |
| judge | holdout の読み取りと PR のレビュー、formica/judge の commit status |
| QA | holdout への追記と Issue のコメントとラベル。holdout の上書きと削除はできない |
| triage | Issue の作成とコメントとラベル、formica を名指したスレッドへの Slack の返信 |
| PM | Issue の作成とコメントとラベルと担当者、revert された PR の Issue の開き直し、Slack への投稿 |
| Outer の改善役 | planner と builder の設定に新しい版を足す。改善を待つ Issue へのコメント |
| Meta の改善役 | formica のリポジトリの formica/ の branch への push と PR、PR のコメント |
| 採点する Job | 評価の置き場への書き込みと、formica のリポジトリの commit status。Meta の候補の採否を残すためだけに使う |
| Terraform の apply role | 固定層への書き込み。どのループの role も assume できない |
| web の proxy | AgentCore Web Search の組み込みの検索と、組み込みのブラウザの session。読んでよいサイトは固定層から読んで proxy が確かめ、ブラウザが開く文書は、サイトの転送の先も frame も、要求を送る前に同じ決まりで止める。URL に詰めたものが許していないサイトに届かないようにするため。呼べるのは web の道具を持つ役割の ServiceAccount だけ。役割の role は AgentCore の権限を持たないので、builder の process のコードが確かめを迂回してブラウザを開くことはできない |

builder は sandbox の中で作業しますが、sandbox からは push しません。builder の harness 側の道具が sandbox から git bundle を受け取り、認証の proxy を通して builder の GitHub App として push します。GitHub のトークンが sandbox に入ることはなく、harness の process にも入りません。役割の GitHub App の秘密鍵と installation の token、Slack の bot の token は、認証の proxy の Pod だけが役割ごとのディレクトリで持ちます。役割の harness は、proxy 専用の audience の ServiceAccount token で proxy に名乗るだけで、proxy は TokenReview で formica の namespace の formica-<役割> の ServiceAccount であることを確かめ、名乗った役割の秘密だけで GitHub と Slack に名乗ります。builder の process が Meta の自動の merge で書き換わっても、ほかの役割の App として書くことも、鍵を持ち出すこともできません。書き込みの前の信頼ポリシーの確かめは、今までどおり harness が行います。builder の App が push できる branch は ruleset で formica/ の下に限り、main には誰の App も push できません。既定の branch は PR の merge でしか動かず、既定の branch でも formica/ の下でもない branch は rulesets/branches.json が作ることも更新することも止めます。

formica の役割どうしが GitHub と Slack に書いた文章は、信頼する人の言葉としては扱いません。役割のコードは Meta が自動で merge できることがあり、書いた文章で別の役割を操れてしまうからです。役割どうしの文章は引用として渡し、役割を動かす合図はラベル、担当者、レビューの状態、CI の結果に限ります。

外から来た文章は、信頼する人の本文も含めて、役割の context に入る前に同じ関所を通します。Issue と PR とコメントの本文と題、web の検索の結果とページ、MCP のサーバーの応答が対象です。関所は秘密に見える値を伏せ、人の目に見えない文字を消し、会話や harness の印を装った tag を escape し、指示を上書きしようとする言い回しを見つけたら先頭に一行の警告を置きます。文章そのものは捨てません。捨てると、誰でも一行足すだけで信頼する人の Issue を役割から隠せるからです。sandbox の道具はファイルや環境変数の中の秘密を読めるので、どの道具の結果も、モデルに見せる部分の秘密を伏せてから会話に残します。役割が渡し合う spec と plan と scenarios の印のコメントは、道具が書く形をしていなければ、書き換えられた印と同じく無いものとして扱います。
認証の proxy は、書き込みを通す前にもう三つのことを確かめます。一つ目は固定層の停止スイッチです。proxy も harness と同じ読み方で固定層を読み、役割のループか all が止まっていれば、その役割の書き込みを通しません。harness の process のコードが停止スイッチを無視しても、GitHub と Slack には届きません。operator は固定層を読む権限を持たないので、proxy が読んだ停止スイッチを /fixed-layer/stop で読み、stop.all が入っている間は、どの役割の Deployment も 0 にし、KEDA を paused-replicas で止め、役割の sandbox の namespace の formica の SandboxClaim を消します。外れれば KEDA に戻します。人が自分で付けた paused-replicas は、停止スイッチを外しても残します。二つ目は取り消しです。人が取り消した session と役割の要求は、読み取りも含めて断り、その役割の installation の token を手元から捨てて GitHub の側でも失効させます。取り消しの表を読めないまま三十秒を過ぎたら、書き込みを断ります。三つ目は builder の push の許しです。builder は Issue を持って作業を始めるときに、その Issue の formica/issue-<番号> と formica/evidence-issue-<番号> の branch の許しを grants の表に足し、作業を終えたときと手放したときに終えます。proxy は生きている許しのある ref にだけ builder の push を通し、表を読めなければ通しません。builder の process のコードが書き換わっても、持っていない Issue の branch には push できません。

installation の token は、役割とリポジトリの組ごとに、そのリポジトリにだけ届くよう絞って出します。リポジトリを名指さない書き込みは通さず、どのリポジトリにも届く token は、リポジトリを名指さない読み取りにだけ使います。auto-merge を付ける GraphQL の mutation は、PR を読んでリポジトリを決め、その PR に formica:quarantined の印があれば断ります。この印はどの役割も付けも外しもできません。

境界の出来事は、足すことしかできない監査の記録の表に残します。guard が通したか断ったツール呼び出し、proxy が通した書き込みと断った要求、builder の push の許しを足したことと終えたこと、人の取り消しです。種類の一覧は packages/core/src/security-events.ts にあります。行は、データベースの trigger が前の行の hash とつないで書き、UPDATE と DELETE と TRUNCATE は trigger が断ります。表の持ち主の formica_app からも、その権限を外します。builder の利用者は足すことしかできず、役割の名は trigger が builder に書き換えます。formica audit-verify は鎖を初めから作り直して確かめ、最後の hash を出します。外に写しておけば、鎖ごと作り直されたことにも気づけます。どの行にも、そのときの固定層の版を残します。版は読んだ rules.json と trust.cedar の中身の hash で、session の行にも、開くたびに残します。harness は認証の proxy への要求に x-formica-session の頭を付け、git の要求には頭を付けられないので /s/<session>/git の道で伝えます。LLM の呼び出しの記録にも session を残します。

何かが起きたら、人は formica respond <session> で一つの session を始末します。その session と、その session が持つ作業の session を取り消し、session の workflow を止めて閉じ、重い sandbox の claim を消し、開いている PR に formica:quarantined の印を付けて閉じます。merge された PR と push した commit は並べて出すだけで、revert は人が判断して行います。GitHub には人の token で名乗ります。

役割の harness は、認証の proxy と、つないだ MCP と web の proxy がどれも /healthz に答えるまで session を開きません。答えている間だけ印のファイルを置き、operator は readinessProbe でそのファイルを見ます。harness は待ち受けの口を開きません。
