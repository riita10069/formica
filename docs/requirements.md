docs の文書に書いた要件を一行に一つずつ書き出し、実装したファイルと、それを確かめるテストを並べた表です。テストはどれも make check で流れます。テストの欄が tools/check.sh の段になっている行は、その段の道具が設定ファイルそのものを検査します。要件の出典は ID の先頭の文字で分かり、T は tenets.md、A は architecture.md、G は agents.md、L は loops.md、H は harness.md、E は events.md、R は trust.md、F は fixed-layer.md です。

| ID | 要件 | 実装 | テスト | 状態 |
|---|---|---|---|---|
| T1 | 人間がエージェントの context に直接書き込む経路を作らず、入力は GitHub、Slack などの共有の場所からだけ入る | packages/harness/src/inbox.ts、packages/connectors/src/connector.ts | packages/harness/test/inbox.test.ts | 済 |
| T2 | 閉じた PR は人間が直さず、その Issue は改善された harness が最初から実装し直す | packages/harness/src/roles/backlog.ts の applyBacklogEntry、packages/harness/src/inbox.ts | packages/harness/test/inner-loop.test.ts、packages/harness/test/inbox.test.ts | 済 |
| T3 | エージェントの定義は Kubernetes の YAML で書き、operator がそれを読んで harness を動かす | operator/api/v1alpha1/agent_types.go、operator/internal/controller/agent_controller.go、deploy/agents/agents.yaml | operator/internal/controller/agent_controller_test.go の TestAgentBecomesAHarnessDeployment | 済 |
| T4 | 使わない資源は手放し、要るときだけ増やす。役割の Deployment は KEDA で、sandbox の node は Cluster Autoscaler で 0 まで縮み、Aurora は負荷に合わせて縮む | operator/internal/controller/agent_controller.go、terraform/eks.tf、terraform/aurora.tf、deploy/autoscaler/cluster-autoscaler.yaml | operator/internal/controller/agent_controller_test.go の TestKEDAScalesIdleRolesToZero、terraform/tests/security.tftest.hcl の unused_capacity_scales_to_zero | 済 |
| T5 | 複数の開発者が同じ task に Issue やレビューで関われるよう、信頼は人ごとに与える | packages/policy/src/cedar.ts、fixed-layer/examples/policy/trust.cedar | packages/policy/test/policy.test.ts | 済 |
| T6 | エージェントは人間と同じように Issue を立て、PR を出し、Slack のスレッドで相談する | packages/harness/src/roles/publisher.ts、packages/harness/src/roles/pm.ts | packages/policy/test/policy.test.ts、packages/harness/test/publisher.test.ts | 済 |
| A1 | session、harness、sandbox を分け、harness は sandbox の外で動き、ツールの実行だけを sandbox に送る | packages/harness/src/sandbox-env.ts、packages/sandbox/src/router.ts | packages/sandbox/test/router.test.ts、packages/harness/test/sandbox-env.test.ts | 済 |
| A2 | session は Aurora PostgreSQL の上に自作した Pi Durable の storage に置く | packages/storage-postgres/src/storage.ts、packages/storage-postgres/src/migrations.ts | packages/storage-postgres/test/storage.conformance.ts | 済 |
| A3 | 自作の storage は Pi Durable の conformance suite で確かめる | packages/storage-postgres/src/storage.ts | packages/storage-postgres/test/storage.conformance.ts | 済 |
| A4 | session ごとに lease を取り、書き込むプロセスを一つに保つ。古い Pod の書き込みは fencing token で拒む | packages/storage-postgres/src/lease.ts、packages/storage-postgres/src/commit.ts | packages/storage-postgres/test/lease.pg.ts | 済 |
| A5 | harness の Pod が落ちたら、lease が切れたあとで別の Pod が同じ session を開いて resume する | packages/harness/src/worker.ts | packages/harness/test/worker.pg.ts、packages/storage-postgres/test/lease.pg.ts | 済 |
| A6 | harness は状態を持たない Deployment で、役割ごとに Deployment と IAM role を分ける | operator/internal/controller/agent_controller.go、terraform/iam.tf | operator/internal/controller/agent_controller_test.go、terraform/tests/security.tftest.hcl | 済 |
| A7 | 重い sandbox は Agent Sandbox の Pod で、runtimeClassName に isolated-sandbox を指定する | deploy/sandbox/template.yaml、packages/sandbox/src/agent-sandbox-provider.ts | tools/manifests/manifests.test.ts、packages/sandbox/test/agent-sandbox.test.ts | 済 |
| A8 | harness は Pod の中の sandboxd を通して重い sandbox を操作する。sandboxd は pi-env の daemon で、exec でつなぐ | packages/sandbox/src/exec-bridge.ts、packages/sandbox/src/kube.ts、images/sandbox/Dockerfile | packages/sandbox/test/agent-sandbox.test.ts | 済 |
| A9 | 軽い sandbox は harness のプロセスの中で動く just-bash で、Pod を立てない | packages/sandbox/src/just-bash-env.ts | packages/sandbox/test/just-bash.test.ts | 済 |
| A10 | 本物の toolchain が要ったときだけ SandboxWarmPool から SandboxClaim で取る | packages/sandbox/src/agent-sandbox-provider.ts、packages/harness/src/sandbox-env.ts の ProvisionExtension | packages/sandbox/test/agent-sandbox.test.ts | 済 |
| A11 | sandbox の Pod には認証情報を何も渡さず、sandbox の ServiceAccount に Pod Identity を関連付けない | deploy/sandbox/template.yaml、terraform/iam.tf | tools/manifests/manifests.test.ts、terraform/tests/security.tftest.hcl の the_sandbox_gets_no_aws_identity | 済 |
| A12 | sandbox が落ちても、そのツール呼び出しがエラーになるだけで harness は続け、次の呼び出しで新しい sandbox を取る | packages/sandbox/src/router.ts | packages/sandbox/test/router.test.ts | 済 |
| A13 | 途中で切れたツール呼び出しは、再実行しても安全なものだけがやり直される | packages/storage-postgres/src/storage.ts | packages/storage-postgres/test/storage.conformance.ts | 済 |
| A14 | 会話ごとに軽い sandbox と重い sandbox を env 関数で振り分ける | packages/harness/src/sandbox-env.ts、packages/sandbox/src/router.ts | packages/sandbox/test/router.test.ts、packages/harness/test/sandbox-env.test.ts | 済 |
| A15 | 使われていない重い sandbox は pause して計算資源を手放し、作業領域の EBS だけを残す | packages/sandbox/src/router.ts、packages/sandbox/src/agent-sandbox-provider.ts、deploy/sandbox/template.yaml | packages/sandbox/test/router.test.ts、packages/sandbox/test/agent-sandbox.test.ts | 済 |
| A16 | 作業ツリーは git bundle にして S3 に置き、SHA を document に記録して、新しい sandbox で戻せる | packages/sandbox/src/worktree.ts、packages/harness/src/extensions/ralph.ts | packages/sandbox/test/router.test.ts、packages/harness/test/ralph.test.ts | 済 |
| A17 | Aurora は PostgreSQL として使い、CloudNativePG に差し替えられる | packages/storage-postgres/src/pool.ts | packages/storage-postgres/test/storage.conformance.ts | 済 |
| A18 | S3 は S3 の API として使い、S3 互換のストレージやファイルに差し替えられる | packages/adapters/src/s3.ts、packages/adapters/src/fs-objects.ts | packages/adapters/test/adapters.test.ts | 済 |
| A19 | EventBridge と SQS は bus インターフェースの裏に置き、NATS JetStream に差し替えられる | packages/core/src/bus.ts、packages/adapters/src/eventbridge-sqs.ts、packages/adapters/src/nats.ts | packages/adapters/test/adapters.test.ts、packages/harness/test/config.test.ts | 済 |
| A20 | Secrets Manager は External Secrets Operator 越しに使い、harness は Secret をファイルとして読むだけにする | deploy/secrets/external-secrets.yaml、packages/core/src/secrets.ts | packages/core/test/core.test.ts、packages/harness/test/config.test.ts | 済 |
| A21 | モデルは Pod Identity で呼ぶ Amazon Bedrock を pi-ai の provider 越しに使う | packages/harness/src/main.ts、terraform/iam.tf | packages/harness/test/config.test.ts、terraform/tests/security.tftest.hcl | 済 |
| A22 | CloudWatch の alarm の状態変化は EventBridge に流し、connector が formica のバスに入れる | terraform/events.tf、packages/connectors/src/alarms.ts、packages/connectors/src/cloudwatch.ts | packages/connectors/test/alarms.test.ts | 済 |
| A23 | インフラは Terraform で管理し、EKS の API は公開しない | terraform/eks.tf | terraform/tests/security.tftest.hcl の nothing_is_public_by_default、tools/check.sh の Terraform の段 | 済 |
| A24 | Nitro Sandbox のために Kubernetes 1.36 以上を求める | terraform/variables.tf | terraform/tests/security.tftest.hcl の nitro_sandbox_needs_kubernetes_1_36 | 済 |
| A25 | harness の道具は Oh My Pi の水準の道具を Pi Durable の extension として作り直す | packages/harness/src/extensions | packages/harness/test/coding.test.ts、packages/harness/test/lsp.test.ts、packages/harness/test/subagent.test.ts | 済 |
| G1 | 権限は役割ごとに分けた Deployment と IAM role で守り、役割を同じ Pod に同居させない | operator/internal/controller/agent_controller.go、terraform/iam.tf、deploy/agents/agents.yaml | tools/manifests/manifests.test.ts、terraform/tests/security.tftest.hcl | 済 |
| G2 | triage は常駐し、イベントの重複を除き、同じ障害のイベントをまとめ、候補を PM に送る | packages/harness/src/roles/triage.ts | packages/harness/test/backlog.test.ts、packages/harness/test/inbox.test.ts | 済 |
| G3 | PM は常駐し、vision を読んで次の機能を決めて spec を書き、Inner Loop に渡す | packages/harness/src/roles/pm.ts | e2e/inner-loop.e2e.ts | 済 |
| G4 | QA は spec と vision から scenario を書き、holdout に置く | packages/harness/src/roles/qa.ts | e2e/inner-loop.e2e.ts | 済 |
| G5 | planner は spec を実装の手順に分ける | packages/harness/src/roles/planner.ts | e2e/inner-loop.e2e.ts | 済 |
| G6 | builder は sandbox で実装し、ビルドとテストを回す | packages/harness/src/roles/builder.ts、packages/harness/src/extensions/ralph.ts | packages/harness/test/ralph.test.ts、e2e/inner-loop.e2e.ts | 済 |
| G7 | judge は新しい sandbox で scenario を流し、satisfaction を出す | packages/harness/src/roles/judge.ts | e2e/inner-loop.e2e.ts、e2e/benchmark.e2e.ts | 済 |
| G8 | publisher は作業ツリーを push して PR を出し、CI を待って merge する。モデルを呼ばない | packages/harness/src/roles/publisher.ts | packages/harness/test/publisher.test.ts | 済 |
| G9 | Outer の改善役は毎日、Meta の改善役は毎週動く | packages/harness/src/roles/outer.ts、packages/harness/src/roles/meta.ts、packages/harness/src/roles/schedule.ts | packages/harness/test/backlog.test.ts、packages/harness/test/outer.test.ts、packages/harness/test/meta.test.ts | 済 |
| G10 | PM は毎朝の計画を sleepUntil で待つ task が起こし、週に一度 Slack に進捗を書く | packages/harness/src/roles/pm.ts、packages/harness/src/roles/schedule.ts | packages/harness/test/backlog.test.ts、packages/policy/test/policy.test.ts | 済 |
| G11 | PM は KPI の変化で起きる | packages/harness/src/inbox.ts、fixed-layer/schema/rules.cue | packages/harness/test/inbox.test.ts | 済 |
| G12 | PM は Sentry と利用状況、backlog と各 task の進み具合を見る。文章は渡さない | packages/harness/src/roles/pm.ts の recent_signals、packages/harness/src/roles/backlog.ts | packages/harness/test/backlog.test.ts | 済 |
| G13 | PM は WIP の上限の中で渡し、触る範囲が重なる task は順に流し、依存する task は merge を待たせる | packages/harness/src/roles/backlog.ts の dispatchRefusal | packages/harness/test/backlog.test.ts | 済 |
| G14 | PM は止まった task を分け直すか捨てる | packages/harness/src/roles/pm.ts の backlog_update、packages/harness/src/roles/inner-loop.ts | packages/harness/test/inner-loop.test.ts、packages/harness/test/backlog.test.ts | 済 |
| G15 | PM はコードを書かず、scenario を読まず、固定層と formica を変えない | packages/policy/src/cedar.ts、packages/harness/src/catalog.ts、fixed-layer/examples/policy/trust.cedar | packages/policy/test/policy.test.ts、packages/harness/test/roles.test.ts | 済 |
| G16 | PM の spec に受け入れ条件を書かせない | packages/harness/src/roles/backlog.ts の leaksScenarios | packages/harness/test/backlog.test.ts | 済 |
| G17 | PM と judge と QA の設定はどのループからも書き換えない | packages/core/src/configs.ts の OUTER_WRITABLE、packages/storage-postgres/src/configs.ts | packages/storage-postgres/test/configs.pg.ts | 済 |
| G18 | triage の候補と task の完了は requestId 付きの submit で届き、同じ知らせは一度しか入らない | packages/harness/src/roles/triage.ts、packages/harness/src/mailbox.ts、packages/storage-postgres/src/directory.ts | packages/harness/test/mailbox.pg.ts、packages/storage-postgres/test/directory.pg.ts | 済 |
| G19 | backlog は PM の会話の document にして history を rewindable にする | packages/harness/src/roles/backlog.ts の BacklogDoc | packages/harness/test/backlog.test.ts | 済 |
| G20 | session をまたぐ依頼と返事は mailbox と RemoteSettled の signal で返し、待つ間は Pod も sandbox も持たない | packages/harness/src/remote.ts、packages/harness/src/mailbox.ts | packages/harness/test/worker.pg.ts | 済 |
| G21 | task を止めれば、配下の会話と sandbox がまとめて止まる | packages/harness/src/remote.ts の abortOwnedSessions、packages/harness/src/worker.ts | packages/harness/test/worker.pg.ts | 済 |
| L1 | Inner Loop は PM の spec から planner、builder、judge、merge までを流す | packages/harness/src/roles/inner-loop.ts | e2e/inner-loop.e2e.ts | 済 |
| L2 | judge は講評だけを返し、scenario の文面は builder に渡さない | packages/harness/src/roles/judge.ts の scrub | packages/harness/test/inner-loop.test.ts | 済 |
| L3 | Outer Loop は planner と builder の prompt、skill、tool の設定をデータとして書き換え、registry を差し替えて再起動せずに反映する | packages/harness/src/roles/outer.ts、packages/storage-postgres/src/configs.ts | packages/harness/test/outer.test.ts、packages/storage-postgres/test/configs.pg.ts | 済 |
| L4 | Outer Loop の変更は前の版に切り替えるだけで戻せる | packages/storage-postgres/src/configs.ts | packages/storage-postgres/test/configs.pg.ts | 済 |
| L5 | Outer Loop の採用条件は、回帰 scenario が通り、ベンチマークで satisfaction が下がらず、コストが増えないこと | fixed-layer/examples/adoption/outer.rego、packages/harness/src/loops/adoption.ts | fixed-layer/examples/adoption/outer_test.rego、packages/harness/test/adoption.test.ts、packages/harness/test/outer.test.ts | 済 |
| L6 | Harness Improvement Loop は formica のコードを PR で直し、記録したイベントを新旧の formica で同じ予算で再生して採否を決め、自動で merge する | packages/harness/src/roles/meta.ts、packages/harness/src/loops/benchmark.ts、fixed-layer/examples/adoption/meta.rego | packages/harness/test/meta.test.ts、fixed-layer/examples/adoption/meta_test.rego、e2e/benchmark.e2e.ts | 済 |
| L7 | 固定層の S3 と judge と QA のイメージに書けるのは Terraform の apply role だけで、どのループの role もそれを assume できない | terraform/storage.tf、terraform/ecr.tf、terraform/iam.tf | terraform/tests/security.tftest.hcl の only_the_apply_role_writes_the_fixed_layer | 済 |
| L8 | Outer Loop は閉じた PR、Slack の反応、revert と reopen、merge 後の Sentry と alarm、Inner の session ログを読む | packages/harness/src/inbox.ts の isReaction、packages/harness/src/roles/outer.ts、packages/harness/src/loops/costs.ts | packages/harness/test/outer.test.ts、packages/connectors/test/connectors.test.ts | 済 |
| L9 | Outer Loop は信頼する送信者の文章だけを読み、文章を prompt に貼らず仮説に直す | packages/harness/src/roles/outer.ts、packages/policy/src/exposure.ts | packages/harness/test/outer.test.ts、packages/policy/test/policy.test.ts | 済 |
| L10 | 反応は QA が回帰 scenario にして holdout に足す。消すことも直すこともしない | packages/harness/src/roles/qa.ts、packages/adapters/src/s3.ts、terraform/storage.tf | packages/harness/test/outer.test.ts、packages/adapters/test/adapters.test.ts、terraform/tests/security.tftest.hcl | 済 |
| L11 | rig は固定層に属し、setup と launch と judge の probe を決める。formica の本体は rig の中身を知らない | fixed-layer/schema/rig.cue、packages/core/src/rig.ts、fixed-layer/examples/rigs | tools/check.sh の固定層の CUE の段、packages/harness/test/ralph.test.ts、e2e/inner-loop.e2e.ts | 済 |
| L12 | 固定層の停止スイッチで、ループごとにも全体でも止められる | packages/core/src/fixed-layer.ts の isStopped、packages/policy/src/cedar.ts | packages/core/test/core.test.ts、packages/policy/test/policy.test.ts | 済 |
| H1 | どの Agent がどの extension を使うかは Agent の YAML に書く | packages/harness/src/roles/common.ts の selectExtensions、operator/internal/controller/agent_controller.go | packages/harness/test/roles.test.ts、operator/internal/controller/agent_controller_test.go | 済 |
| H2 | coding は read、edit、write、grep、find を持ち、edit は hashline で内容のハッシュを目印に書き換える | packages/harness/src/extensions/coding.ts、packages/harness/src/extensions/hashline.ts | packages/harness/test/coding.test.ts | 済 |
| H3 | lsp は sandbox で LSP サーバーを動かして openProcess でつなぎ、定義、参照、書き込みのたびの診断を返す | packages/harness/src/extensions/lsp.ts、packages/harness/src/extensions/lsp-client.ts | packages/harness/test/lsp.test.ts | 済 |
| H4 | mcp は認証情報が要らないサーバーを sandbox で動かし、要るものは harness 側の proxy の後ろに置く | packages/harness/src/extensions/mcp.ts、packages/harness/src/mcp-proxy.ts、deploy/mcp-proxy/mcp-proxy.yaml | packages/harness/test/mcp.test.ts、packages/harness/test/mcp-proxy.test.ts | 済 |
| H5 | MCP の proxy だけがトークンを Secrets Manager から取り出し、呼び手は TokenReview で確かめる | packages/harness/src/mcp-proxy.ts、operator/internal/controller/agent_controller.go | packages/harness/test/mcp-proxy.test.ts、operator/internal/controller/agent_controller_test.go の TestHarnessMCPServersGetAProxyToken | 済 |
| H6 | MCP の道具も guard を通る | packages/harness/src/extensions/guard.ts、packages/harness/src/extensions/mcp.ts | packages/harness/test/guard.test.ts、packages/harness/test/mcp.test.ts | 済 |
| H7 | subagent は調べものや要約を子の会話に任せる | packages/harness/src/extensions/subagent.ts | packages/harness/test/subagent.test.ts | 済 |
| H8 | memory はリポジトリごとに学んだことを Aurora の表に残し、次の run で呼び出す | packages/harness/src/extensions/memory.ts、packages/storage-postgres/src/memories.ts | packages/harness/test/memory.test.ts、packages/storage-postgres/test/memories.pg.ts | 済 |
| H9 | context は acp-kernel の compress、decompress、search_context、acp_status を持ち、beforeRequest で畳んだ範囲を要約に置き換え、元の発言は storage に残す | packages/harness/src/extensions/context.ts | packages/harness/test/context.test.ts | 済 |
| H10 | review は優先度と確信度を付けたレビューを子の会話で行い、judge に渡す前に直させる | packages/harness/src/extensions/review.ts、packages/harness/src/extensions/ralph.ts | packages/harness/test/subagent.test.ts、packages/harness/test/ralph.test.ts | 済 |
| H11 | guard は Cedar の信頼ポリシーで、すべてのツール呼び出しを beforeTool で確かめる | packages/harness/src/extensions/guard.ts、packages/policy/src/cedar.ts | packages/harness/test/guard.test.ts | 済 |
| H12 | Pi Durable の compaction は context があふれそうなときの最後の手段にだけ使う | packages/harness/src/roles/common.ts の HARNESS_SETTINGS | packages/harness/test/inner-loop.test.ts | 済 |
| H13 | 常駐する triage と PM は acp-kernel で畳み続け、builder は一件ごとに新しい context と handoff の覚え書きで始める | deploy/agents/agents.yaml、packages/harness/src/roles/inner-loop.ts、packages/harness/src/remote.ts | tools/manifests/manifests.test.ts、e2e/inner-loop.e2e.ts | 済 |
| H14 | builder が終わったと答えても、onYield がテスト、型検査、plan の残りを確かめ、残っていれば continue で戻す | packages/harness/src/extensions/ralph.ts | packages/harness/test/ralph.test.ts | 済 |
| H15 | afterRun はテストが通れば commit して tag を打ち、通らなければ最後に通った tag に戻す | packages/harness/src/extensions/ralph.ts | packages/harness/test/ralph.test.ts | 済 |
| H16 | judge の satisfaction が閾値に届かなければ講評を plan に足してループを続ける | packages/harness/src/roles/inner-loop.ts | e2e/inner-loop.e2e.ts | 済 |
| H17 | 止める条件は task の予算と回数の上限だけで、超えたら task を PM に戻す | packages/harness/src/roles/inner-loop.ts の overBudget | packages/harness/test/inner-loop.test.ts | 済 |
| H18 | 何回続けても plan が進まなければ PM に戻す | packages/harness/src/roles/inner-loop.ts の afterBuild | packages/harness/test/inner-loop.test.ts | 済 |
| H19 | ツールの出力を切り詰め、コンパイルエラーの大量の出力で context を埋めない | packages/harness/src/checks.ts の tail、packages/harness/src/extensions/ralph.ts | packages/harness/test/inner-loop.test.ts | 済 |
| H20 | afterFailedRun を continue にし、プロセスとモデルの失敗は Pi Durable の resume と retry に任せる | packages/harness/src/roles/common.ts の HARNESS_SETTINGS | packages/harness/test/inner-loop.test.ts、packages/harness/test/worker.pg.ts | 済 |
| H21 | task ごとの予算と回数の上限を固定層に置く | fixed-layer/schema/rules.cue、packages/core/src/fixed-layer.ts | packages/core/test/fixed-layer.test.ts | 済 |
| E1 | Slack は Socket Mode と同じ形でイベントを流す mock で受ける | packages/mocks/src/slack.ts、packages/connectors/src/slack.ts | packages/mocks/test/mocks.test.ts、packages/connectors/test/connectors.test.ts | 済 |
| E2 | GitHub は署名付きの webhook を送る mock で受け、mock は git の置き場を兼ねる | packages/mocks/src/github.ts、packages/connectors/src/github.ts | packages/mocks/test/mocks.test.ts、packages/connectors/test/connectors.test.ts | 済 |
| E3 | Sentry は署名付きの webhook を送る mock で受ける | packages/mocks/src/sentry.ts、packages/connectors/src/sentry.ts | packages/mocks/test/mocks.test.ts、packages/connectors/test/connectors.test.ts | 済 |
| E4 | Outlook は Graph の delta query と同じ形で返す mock から取りに行く | packages/mocks/src/outlook.ts、packages/connectors/src/outlook.ts | packages/mocks/test/mocks.test.ts、packages/connectors/test/connectors.test.ts | 済 |
| E5 | CloudWatch は本物を使う | terraform/events.tf、packages/connectors/src/alarms.ts | packages/connectors/test/alarms.test.ts | 済 |
| E6 | connector が形をそろえ、ルールで間引き、本文は S3 に置いてバスには参照だけを流す | packages/connectors/src/connector.ts | packages/connectors/test/connectors.test.ts | 済 |
| E7 | EventBridge の archive に全部のイベントを残し、過去の流れを再生できる | terraform/events.tf、packages/adapters/src/eventbridge-sqs.ts、packages/harness/src/loops/benchmark.ts | packages/core/test/core.test.ts、packages/adapters/test/adapters.test.ts、e2e/benchmark.e2e.ts | 済 |
| E8 | triage は requestId に送信元のイベント ID を使い、同じイベントを二度処理しない | packages/harness/src/inbox.ts | packages/harness/test/inbox.test.ts、packages/storage-postgres/test/directory.pg.ts | 済 |
| E9 | Sentry のエラー、alarm、Slack の報告が同じ障害なら一つの候補にまとめる | packages/harness/src/roles/triage.ts の candidateKey | packages/harness/test/backlog.test.ts | 済 |
| E10 | 信頼ポリシーに従って、送信元ごとに作ってよい候補の種類を変える | packages/policy/src/cedar.ts、packages/harness/src/roles/triage.ts | packages/policy/test/policy.test.ts | 済 |
| E11 | CI の結果は signal で待ち、待つ間は Pod も sandbox も持たない | packages/harness/src/inbox.ts の ciKey、packages/harness/src/roles/publisher.ts | packages/harness/test/publisher.test.ts、packages/harness/test/inbox.test.ts | 済 |
| E12 | 出力は mock-github への PR と merge、mock-slack のスレッドへの返信 | packages/harness/src/roles/publisher.ts、packages/connectors/src/github.ts、packages/connectors/src/slack.ts | e2e/inner-loop.e2e.ts、packages/harness/test/publisher.test.ts | 済 |
| E13 | mock は ClusterIP の Service として動かし、外に公開しない | deploy/mocks/mocks.yaml | tools/manifests/manifests.test.ts | 済 |
| E14 | mock はイベントを差し込む API と、formica が書き込んだ内容を記録する仕組みを持つ | packages/mocks/src/http.ts、packages/mocks/src/github.ts、packages/mocks/src/slack.ts | packages/mocks/test/mocks.test.ts | 済 |
| E15 | ベンチマークも mock の上で流し、本物のサービスなしで formica 全体を試せる | packages/harness/src/loops/benchmark.ts、packages/harness/src/loops/mock-factory.ts | e2e/benchmark.e2e.ts | 済 |
| E16 | 公開の webhook の口は enable_public_webhooks が true のときだけ作り、既定では作らない | terraform/webhooks.tf、terraform/variables.tf | terraform/tests/security.tftest.hcl の nothing_is_public_by_default と webhooks_appear_only_when_asked_for | 済 |
| E17 | 公開の口の Lambda は署名を確かめ、署名のない要求はバスに入る前に捨てる | packages/connectors/src/lambda.ts、packages/connectors/src/signature.ts | packages/connectors/test/lambda.test.ts、packages/connectors/test/connectors.test.ts | 済 |
| E18 | Slack は Socket Mode で formica から外へつなぎ、Outlook は delta query で取りに行くので公開口が要らない | packages/connectors/src/slack.ts、packages/connectors/src/outlook.ts | packages/connectors/test/connectors.test.ts、packages/mocks/test/mocks.test.ts | 済 |
| E19 | Pi Durable の signal とバスには大きなものを入れず、参照で送る | packages/connectors/src/connector.ts、packages/harness/src/inbox.ts | packages/connectors/test/connectors.test.ts | 済 |
| R1 | 既定では誰も信頼せず、信頼は人ごとに GitHub の login と Slack の user ID の allowlist で与える | packages/policy/src/cedar.ts、fixed-layer/examples/rules.cue | packages/policy/test/policy.test.ts | 済 |
| R2 | allowlist にない人の Issue も、allowlist の人がラベルを付けた時点で信頼する | packages/policy/src/cedar.ts、packages/connectors/src/github.ts | packages/policy/test/policy.test.ts、packages/connectors/test/connectors.test.ts | 済 |
| R3 | 信頼する人には本文を、Sentry と CloudWatch には引用を、それ以外には件数と ID だけを渡す | packages/policy/src/exposure.ts | packages/policy/test/policy.test.ts | 済 |
| R4 | 信頼する人は機能、修正、調査の候補を、システムは修正と調査の候補だけを作れ、それ以外の人は作れない | packages/policy/src/cedar.ts、fixed-layer/examples/policy/trust.cedar | packages/policy/test/policy.test.ts | 済 |
| R5 | GitHub では allowlist のリポジトリへの push、PR の作成と merge、Issue の作成、自分の PR と元の Issue へのコメントだけをする | packages/policy/src/cedar.ts、packages/harness/src/roles/publisher.ts | packages/policy/test/policy.test.ts | 済 |
| R6 | Slack では allowlist のチャンネルで、関わったスレッドへの返信、相談のスレッドの作成、週に一度の進捗だけをする | packages/policy/src/cedar.ts、packages/harness/src/roles/pm.ts | packages/policy/test/policy.test.ts | 済 |
| R7 | Outlook、Sentry、CloudWatch は読むだけで、送らない | packages/policy/src/cedar.ts | packages/policy/test/policy.test.ts | 済 |
| R8 | sandbox の Pod は権限を持たず、egress は package registry の proxy だけ | deploy/sandbox/network-policy.yaml、deploy/registry-proxy/proxy.yaml | tools/manifests/manifests.test.ts | 済 |
| R9 | judge だけが holdout を読め、QA は holdout に足すだけで上書きも削除もできない | terraform/storage.tf、terraform/iam.tf、packages/policy/src/cedar.ts | terraform/tests/security.tftest.hcl の the_holdout_only_grows_and_only_the_judge_reads_it、packages/policy/test/policy.test.ts | 済 |
| R10 | 役割ごとの権限は trust.md の表のとおり最小にする | terraform/iam.tf | terraform/tests/security.tftest.hcl | 済 |
| R11 | GitHub のトークンは publisher だけが持ち、harness 側のツールだけが使う | deploy/agents/agents.yaml、packages/harness/src/roles/publisher.ts | tools/manifests/manifests.test.ts、packages/harness/test/publisher.test.ts | 済 |
| R12 | builder は push せず、publisher が sandbox から git bundle を受け取って harness 側で push する | packages/harness/src/roles/publisher.ts、packages/sandbox/src/worktree.ts | packages/harness/test/publisher.test.ts | 済 |
| F1 | formica のリポジトリには固定層の schema と雛形と例だけを置く | fixed-layer/schema、fixed-layer/templates、fixed-layer/examples | packages/core/test/fixed-layer.test.ts | 済 |
| F2 | KPI、予算、WIP の上限は CUE で書き、検証して JSON に書き出し、harness はその JSON を読む | fixed-layer/schema/rules.cue、fixed-layer/examples/rules.json、packages/core/src/fixed-layer.ts | packages/core/test/fixed-layer.test.ts、tools/check.sh の固定層の CUE の段 | 済 |
| F3 | 信頼ポリシーは Cedar で書き、cedar-wasm で harness の中で評価する。triage が候補を作るときも同じ | fixed-layer/schema/formica.cedarschema、packages/policy/src/cedar.ts | packages/policy/test/policy.test.ts、packages/harness/test/guard.test.ts | 済 |
| F4 | 採用条件は Rego で書き、ベンチマークのあとに Job で評価し、決定ログを残す | fixed-layer/examples/adoption、packages/harness/src/loops/adoption.ts、packages/harness/src/loops/jobs.ts、deploy/jobs/evaluation.yaml | packages/harness/test/adoption.test.ts、fixed-layer/examples/adoption/outer_test.rego | 済 |
| F5 | QA と judge と triage の prompt は Promptfoo で、既知の合否と一致するか、混ざった指示に従わないかを確かめる | fixed-layer/examples/promptfoo | fixed-layer/examples/promptfoo/promptfooconfig.offline.yaml、tools/check.sh の Promptfoo の段 | 済 |
| F6 | Inspect AI はベンチマークの結果を judge の scorer で集める | fixed-layer/examples/inspect/formica_benchmark.py | tools/check.sh の Inspect AI の段 | 済 |
| F7 | rig の manifest は CUE の schema で検証する | fixed-layer/schema/rig.cue | tools/check.sh の固定層の CUE の段 | 済 |
| F8 | scenario は Gherkin で書き、step definition も holdout に入れ、judge が rig の probe で確かめる | packages/harness/src/roles/judge.ts、packages/harness/src/roles/qa.ts、fixed-layer/examples/benchmark/scenarios | e2e/inner-loop.e2e.ts、e2e/benchmark.e2e.ts | 済 |
| F9 | spec の雛形から Acceptance Scenarios を外し、user story、機能要件、成功条件だけを残す | fixed-layer/templates/spec-template.md、packages/harness/src/roles/backlog.ts の renderSpec | packages/harness/test/backlog.test.ts | 済 |
| F10 | vision とやらないことは constitution の隣に Markdown で置く | fixed-layer/templates/vision.md、fixed-layer/templates/constitution.md、fixed-layer/examples/vision.md | packages/harness/test/backlog.test.ts、e2e/inner-loop.e2e.ts | 済 |
| F11 | 固定層の schema に触る PR だけが Code Owner のレビューを待ち、formica の GitHub App は bypass に入れない | .github/CODEOWNERS、.github/rulesets/main.json | packages/core/test/governance.test.ts | 済 |
| F12 | コンテナのイメージは Dockerfile で書き、Finch でビルドする | images/harness/Dockerfile、images/sandbox/Dockerfile、images/operator/Dockerfile | tools/check.sh の hadolint の段 | 済 |
