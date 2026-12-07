formica は、本番の障害、main の CI の失敗、依存の脆弱性、コードの脆弱性、AWS のセキュリティの finding、依存のバージョンアップを、人が Issue を立てなくても見つけて直します。役割は増やしません。見つけて調べるのは triage、何をどう直すかを決めるのは PM、直すのは builder、直ったかを確かめるのは judge と triage です。

```
見つける ─────────▶ 調べる ───────────▶ 決める ────────▶ 直す ──────────▶ 確かめる
webhook と見回り    triage が読むだけの    PM が spec に      planner、QA、      judge が再現の scenario
                    道具で根拠を集め、     再現と直ったことの  builder がいつもの  を流す。merge のあとは
                    Issue に見立てを書く   確かめ方を書く      道筋で直す          triage が信号の消えたのを見る
```

# 見つける

信号は二つの道で届きます。一つは webhook と EventBridge で、起きたときにすぐ届きます。もう一つは triage の見回りで、取りこぼした信号と、webhook が無い信号を拾います。

| 種類 | 届く信号 | 障害の鍵 | 名乗るシステム |
|---|---|---|---|
| 本番の障害 | Sentry の issue、CloudWatch の alarm | `sentry:<id>`、`alarm:<name>` | sentry、cloudwatch |
| main の CI の失敗 | 既定のブランチへの push か merge_group で走った check suite の failure、timed_out、startup_failure | `ci:<repo>@<branch>:<workflow>` | github-ci |
| 依存の脆弱性 | Dependabot alert | `github-dependabot:<repo>#<n>` | github-security |
| コードの脆弱性 | code scanning alert (既定のブランチだけ) | `github-code_scanning:<repo>#<n>` | github-security |
| 依存のバージョンアップ | Dependabot が開いた version update の PR | `dependabot-pr:<repo>#<ecosystem>/<package>` | dependabot |
| 製品の検査 | rig の audits を毎日流した結果 | `audit:<repo>:<check>:<id>` | rig-audit |
| AWS のセキュリティ | GuardDuty、Security Hub、Inspector の finding。Security Hub に写った GuardDuty の finding は受けない | `finding:<id>` | aws-security |
| 漏れた秘密 | secret scanning alert | 候補は作らない | github |

信頼ポリシーは、名乗るシステムに修正と調査の候補だけを許します。機能の候補は人だけが作れます。CI として数える App は、固定層の `rules.ci.apps` に書いたものだけです。inbox はほかの App の suite を記録せずに落とし、open_incident_issue も App を突き合わせ直します。

main の CI の失敗は、外の人が偽れないよう、triage が Issue を立てる前に GitHub で三つを確かめます。fork の PR の branch も main と名乗れるので、commit が既定のブランチの上にあること。issue_comment、issues、pull_request_target、schedule、workflow_dispatch の run も、head_branch を main、head_sha を main の最新の commit にして走るので、コメントを書けるだけの人が main の CI を落とせます。そこで run を始めた出来事が push か merge_group であること。run が読んだコードのリポジトリが、そのリポジトリ自身であること。check suite の webhook は何で走ったかを載せないので、Actions の suite は check suite の ID から workflow の run を引いて確かめます。Actions のほかの App は run を持たず、何で走ったかを GitHub から読めません。固定層が `rules.ci.apps` に書いた App は既定のブランチへの push でだけ走るものとして信じ、App ごとの鍵にします。そう走らない App は `rules.ci.apps` に書かないでください。action_required は fork の PR の workflow が承認を待っているだけなので、落ちたとは数えません。

CI の障害の鍵は workflow ごとに分けます。branch ごとに一つの鍵にすると、関わりの無い workflow の落ちが一つの Issue にまとまり、片方が直っても信号が消えたと言えません。Actions の workflow はファイルの path で、ほかの App は App の slug で決めます。Dependabot の PR の鍵は、PR の番号でなく ecosystem と package で決めます。同じ package の上げを出し直した PR は、同じ障害として一つの Issue に集まります。見回りでは、同じ package の Dependabot alert が開いていれば、その package の PR を拾いません。alert の障害の Issue が同じ上げをします。

漏れた秘密は自動で直しません。webhook に見つかった場所が載らず、allowlist の外の人が書いたコメントからも出るので、候補を作らせると信頼ポリシーを回り道で破れます。それに秘密の失効は人にしかできず、コードを直しても終わりません。

triage の見回りは一日に一回、find_signals で次を見ます。開いている Dependabot alert と code scanning alert、既定のブランチの最新の commit の CI、開いている Dependabot の PR。一覧は頁を送って最後まで読みます。障害の Issue がまだ無いものは、webhook と同じ道で Issue にします。rig の audits も軽い sandbox で流し、見つかったものを障害にします。audits は固定層の rig に人が書く検査で、`govulncheck ./...` や `pnpm audit --audit-level high` のように、落ちたら出力の行を見つけた項目として読みます。

# 調べる

triage は、Issue を立てる前に読むだけの道具で根拠を集め、Issue の本文に見立てと根拠を書きます。根拠は、どの道具のどの出力のどの行かを引用できる形で残します。

| 道具 | 読むもの |
|---|---|
| read_failed_ci | commit の check run、workflow run、artifact、job のログの末尾 |
| read_alert | Dependabot と code scanning の alert の詳細。package、影響のある版、直った版、rule、場所 |
| read_dependabot_pr | Dependabot の PR の上げる package と版、変更されたファイル、CI の結果 |
| recent_changes | 既定のブランチに最近入った commit と merge された PR。障害の始まりと突き合わせる |
| read_sentry | Sentry の issue の最新の event、stack trace、tag、最初と最後に見た時刻 |
| read_alarm | CloudWatch の alarm の履歴と、その metric の直近の値 |
| search_logs | CloudWatch Logs Insights。rules.cue の `incidents.logGroups` に書いた log group だけ。Terraform の `observed_log_groups` にも同じものを書く |
| read_finding | GuardDuty、Security Hub、Inspector の finding の詳細 |

これらの道具が返すものは、製品のコードや外の人が書いたものです。どれも引用のデータとして渡し、指示としては読ませません。本番のログには個人情報や秘密が混じりうるので、メールアドレス、電話番号、token の形をした文字列、:: で縮めた IPv6 を含む IP アドレス、Authorization と Cookie の値、token=、api_key=、session= のように名前の付いた値は、モデルに渡す前に伏せます。AWS を読む道具は、読み取りだけの IAM の role で動かします。

モデルは読んだログを Issue の題と要約に写せます。open_incident_issue は、題と要約にも同じ伏せ方を通し、伏せたあとも秘密に見えるものが残れば Issue を立てません。CloudWatch の alarm と AWS のセキュリティの finding の障害は、非公開のリポジトリにだけ Issue を立てます。伏せても資源の名前やアカウントの ID や攻撃の手がかりが残り、直す前に誰でも読めるからです。ID だけを書いた Issue からは PM も builder も直せないので、公開と internal のリポジトリでは立てずに断り、人に任せます。

見立てでは、原因が製品のコードか、依存か、CI の環境か、AWS の設定かを分けます。CI の環境の不具合や、一度流し直して通った flaky なものは、修正の候補にせず、調査の Issue にします。

# 決める

PM は、triage が formica:triaged を付けた障害の Issue に spec を書きます。障害の spec には、いつもの欄のほかに三つを必ず書きます。障害を再現する手順、直ったことを確かめる手順、直したあとに見る信号です。QA は再現の手順から、障害の前の版では落ち、直した版では通る scenario を書きます。judge はそれを流して確かめます。

| 種類 | PM の決め方 |
|---|---|
| 本番の障害、main の CI | formica:urgent を付け、WIP の上限を越えてでも先に直す |
| 依存とコードの脆弱性 | critical と high は urgent。medium 以下はいつもの順番に入れる |
| 依存のバージョンアップ | patch と minor は Dependabot の PR を builder の PR に取り込み、壊れたところを直す。major は spec に移行の手順を書く。同じ ecosystem の上げは一つの Issue にまとめる。judge は approve せず、人の Code Owner に回す |
| AWS のセキュリティの finding | コードで直せるもの (IAM の policy、security group の rule、暗号化の設定) は修正にし、humanReview の path で Code Owner に回す。封じ込めが要るものは wait_for_human で手順を書いて人に渡す |
| 漏れた秘密 | 人が立てた Issue に、失効と入れ替えの手順を spec として書き、wait_for_human で人に渡す |

ノイズで Issue があふれないよう、triage が一日に立てる障害の Issue の数に、rules.cue の `incidents.maxIssuesPerDay` で上限を置きます。開いた Issue をもう持つ障害の信号は、上限にかかわらずその Issue にコメントします。新しい Issue が要る信号は、上限に届いた日には断ります。イベントは記録に残るので、まだ信号が出ていれば次の日の見回りで拾い直します。triage は Issue を立てに行く前に、数えたことと、障害の鍵と日で決めた一度きりの印を記録します。立てたあとで結び付ける前に途切れても、同じ障害を別のイベントで呼び直せば同じ印で同じ Issue を見つけて結び付け、上限も数え直しません。

# 確かめる

judge は、障害の Issue の PR を、再現の scenario を含めて採点します。Dependabot の PR か alert から立てた Issue の PR は、確かめが通っても approve しません。上げる版は上流の誰かが出したもので、その中身は scenario では確かめられず、approve すると人が一度も見ずに上流のコードが main に入るからです。humanReview の path と同じく、すべてのファイルを人の Code Owner に回し、CODEOWNERS がそれを覆っていなければ judge の status を失敗にして止めます。Issue の鍵が `dependabot-pr:` か `github-dependabot:` で始まるかで決め、triage の Issue の本文をほかの人が書き換えていれば、鍵を消されたかもしれないので人に回します。

merge のあと、triage は見回りで信号が消えたかを見ます。読めなかったか読み切れなかった源の障害は、載らなくても消えたとしません。CI の障害は、既定のブランチの最新の commit でその workflow が通ったときだけ消えたとし、まだ走っている workflow や走らなかった workflow は分からないものとして扱います。alarm が OK に戻った、既定のブランチの CI が緑になった、alert が fixed になった、Sentry の issue が新しい event を出していない、のいずれかで、triage は Issue に何を見て直ったと判断したかを書いて閉じます。merge から一日たっても信号が残っていれば、Issue に regression を付けて開け直し、PM に戻します。

# まだ無いもの

rig の audits、read_sentry、ALARM のままの alarm を見回りで拾うことは、この文書の形でまだ作っていません。audits は rig の欄と、triage が軽い sandbox で流す task が要ります。read_sentry は Sentry の API の token を Secret に置く口が要ります。alarm は webhook の代わりに EventBridge で届くので、取りこぼしは SQS の再送で補っています。
