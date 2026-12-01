![formica のアーキテクチャ](assets/architecture.png)

formica は、Anthropic が Managed Agents で示した分け方に沿って、エージェントを session、harness、sandbox の3つに分けます。session は起きたことをすべて追記していく永続的なログです。harness はモデルを呼び、モデルが出したツール呼び出しを振り分けるループです。sandbox はコードを実行し、ファイルを編集する場所です。3つは互いの中身を知らないので、どれかを差し替えても残りは変わりません。

harness を sandbox の中に入れないことが、formica の構成の出発点です。エージェントが bash、read、write といったツールを呼んだときだけ、その実行を sandbox に送ります。sandbox はツールの一つにすぎず、壊れたらツールのエラーとしてモデルに返し、新しい sandbox を用意します。harness も使い捨てで、落ちた harness が持っていた session は、別の harness が開き直して続きから再開します。

| 部品 | formica での実装 |
|---|---|
| session | Pi Durable の storage を Aurora PostgreSQL の上に自作する。session ごとに lease を取り、書き込むプロセスを一つに保つ |
| harness | Pi Durable の worker。状態を持たない Deployment として EKS で動かし、役割ごとに Deployment と IAM role を分ける。lease が切れた session は別の Pod が拾って resume する |
| 重い sandbox | Agent Sandbox の Sandbox Pod。runtimeClassName に isolated-sandbox を指定し、EKS の Nitro Sandbox で Pod ごとに専用カーネルの microVM に閉じ込める。harness は Pod の中の sandboxd を通して操作する。sandboxd は pi-env の daemon で、harness は Kubernetes の exec でその標準入出力につなぐので、Pod は待ち受けのポートを開けない |
| 軽い sandbox | harness のプロセスの中で動く just-bash。ファイルシステムはメモリ上にあり、Pod を立てない |
| provision | 本物の toolchain が要ったときだけ、SandboxWarmPool から SandboxClaim で取る。builder と judge と Meta の作業の session は、ビルドとテストを必ず流すので初めから取る。ほかの役割は、Agent の YAML に sandbox を書き、instance が FORMICA_SANDBOX と sandbox の namespace の RoleBinding を渡したときだけ、provision を呼んで取る。sandbox を書いた Agent には operator が Kubernetes のトークンと sandbox の上限と長い猶予を付け、書かずに FORMICA_SANDBOX だけを渡された役割は起動しない。今の deploy で渡しているのは builder と judge と Meta だけで、渡していない役割の YAML に provision と browser を書くと harness は起動しない |
| 認証情報 | Secrets Manager と EKS Pod Identity。GitHub の App と Slack の bot と MCP の鍵は proxy だけが持ち、役割の harness は proxy 専用の audience の ServiceAccount token で proxy に名乗るだけにする。Managed Agents の、harness に認証情報を知らせない形に合わせる。sandbox の Pod には何も渡さない |

Pi Durable は 2026-11-24 時点で実験的なパッケージで、README には "The API changes without notice between releases." とあります。formica は session、harness、sandbox のインターフェースを自分で定義し、Pi Durable はその最初の実装として使います。Pi Durable の storage は一度に一つのプロセスしか書けず、プロセスをまたぐロックもありません。Aurora の上に自作する storage は、この制約を session ごとの lease で守ります。自作の storage は、Pi Durable に付いている conformance suite で確かめます。

node はすべて EKS Auto Mode が出します。組み込みの system と general-purpose の NodePool を使い、Karpenter が Pod に合わせて node を出し入れするので、仕事が無ければ node を手放します。VPC CNI、kube-proxy、CoreDNS、EBS CSI、Pod Identity の agent も Auto Mode が node と一緒に受け持ち、NetworkPolicy は kube-system の amazon-vpc-cni の ConfigMap で効かせます。Nitro Sandbox を使うには Kubernetes 1.36 以上が要ります。Auto Mode には isolated-sandbox の RuntimeClass があり、sandbox の Pod に runtimeClassName を書けば、Nitro Sandbox を動かせる node を Auto Mode が出します。isolated-sandbox の guest には、node の IMDS とは別に guest の中で答える 169.254.169.254 があります。node の上で効く NetworkPolicy はこの宛先に届かず、Auto Mode の NodeClass にも IMDS を切る設定はありません。guest の IMDS が返すのは置き場とサービスの情報だけで、iam/ の path は 404 を返し、node の IAM role の認証情報は渡しません。Pod Identity の 169.254.170.23 への問い合わせは node の Pod Identity Agent に渡り、NetworkPolicy を通るので、sandbox の egress はこの宛先も IMDS の IPv4 と IPv6 の宛先も許しません。そのうえで sandbox の ServiceAccount には Pod Identity を関連付けず、node の role には cluster に入ってイメージを pull する最小の権限だけを持たせ、ENI は Auto Mode が cluster の role で作り替えます。tools/e2e/sandbox-escape.sh は本物の cluster で、guest の IMDS が認証情報を返さないことと、Pod Identity に届かないことを確かめます。この振る舞いは 2026-12-01 時点の [AWS Nitro Sandbox on Amazon EKS Blueprints](https://github.com/aws-samples/sample-eks-nitro-sandbox) の記述に拠ります。

session をまたぐオーケストレーションは Temporal に移します。session の配置と所有、依存、承認の待ち、定期実行、運用の操作を Temporal の workflow で持ち、Pi Durable は session の中の実行だけを受け持ちます。分け方とスケールの決め方は orchestration.md に書きます。

耐障害性は session を外に置くことで得ます。sandbox が落ちても、そのツール呼び出しがエラーになるだけで harness は応答を続けます。harness の Pod が落ちたら lease が切れ、別の Pod が同じ session を開いて resume します。Pi Durable はモデル呼び出しとツール呼び出しを checkpoint 付きの task として記録するので、途中で切れたツール呼び出しは、再実行しても安全なものだけがやり直されます。

スケーリングでは、すべてのエージェントに重い sandbox を持たせません。仕様を読む、ログを grep する、diff を見るといった作業は just-bash で済ませ、ビルドやテストが要るときだけ重い sandbox を取ります。Pi Durable の env 関数はツール呼び出しのたびに会話の ID を受け取るので、どちらで動かすかをそこで振り分けます。

コストは sandbox を消せるようにして抑えます。一定時間使われていない sandbox は pause して計算資源を手放し、作業領域の EBS だけを残します。作業ツリーは git bundle にして S3 にも置き、その SHA を Pi Durable の document に記録するので、EBS を消したあとでも新しい sandbox で作業ツリーを戻せます。session は Aurora にあるので、sandbox を何度消しても会話は残ります。harness の Pod が落ちて眠らせも消しもされなかった claim は、operator が後片付けします。provider は claim を取ったときと眠らせたときに使った時刻を annotation に書き、operator はその時刻から 24 時間使われていない formica の claim を消します。止めた builder と judge の run は、sandbox を消す前に作業領域を tar.gz に包んで残します。builder の包みは自分の bundle の置き場に、judge の包みは scenario の値が写りうるので holdout の置き場に置きます。重い sandbox で流した command は、command、作業ディレクトリ、終了コード、かかった時間、session と claim の名前を、harness が JSON の一行にして Pod の標準出力に書きます。sandbox の中の process は、この記録を書き換えられません。Aurora は Serverless v2 で負荷に合わせて縮みますが、常駐する triage の Pod と、役割を 0 から起こす KEDA の問い合わせが接続を持ち続けるので、formica が動いている間は止まりません。止まるのは formica そのものを止めて接続が無くなったときだけです。役割を起こすまでの遅れを短く保つ方を選びました。

AWS の製品は、EKS を動かす基盤そのものか、formica の側に差し替え用のインターフェースを置けるものだけを使います。アプリのコードが製品固有の API に直接縛られないようにしておけば、あとからオープンな部品に移せます。

| AWS の製品 | 使い方 | 差し替え先 |
|---|---|---|
| EKS、EC2 の Nitro Sandbox、EBS、IAM、KMS、VPC | EKS を動かす基盤としてそのまま使う | |
| Aurora PostgreSQL | PostgreSQL として使う | CloudNativePG |
| S3 | S3 の API として使う | S3 互換のオブジェクトストレージ |
| EventBridge と SQS | formica の bus インターフェースの裏に置く | NATS JetStream |
| Secrets Manager | External Secrets Operator 越しに使う | External Secrets Operator が対応するほかの保管先 |
| Amazon Bedrock | pi-ai の provider 越しに使う | pi-ai が対応するほかの provider |
| CloudWatch | alarm の状態変化を EventBridge から SQS に流し、connector が alarm の受け口のインターフェースから読む | Prometheus と Alertmanager |

2026-11-24 までに決めたことは次のとおりです。

| 決めたこと | 選んだもの | 選ばなかったもの |
|---|---|---|
| 実行基盤 | EKS | Lambda MicroVM |
| session の保存先 | Aurora PostgreSQL に自作した Pi Durable の storage | Pod の EBS に置く SQLite。Pod がボリュームに縛られ、別の AZ に移れない |
| sandbox の隔離 | EKS の Nitro Sandbox と Agent Sandbox | gVisor と Kata |
| harness | Pi Durable | KAgent。Session と Sandbox を自前で持ち、Agent Sandbox を使わないので、session の保存先が二つになる |
| モデル | Pod Identity で呼ぶ Amazon Bedrock | API キーを持つ方式 |
| 外部サービス | CloudWatch 以外は mock | 本物への接続 |
| 信頼ポリシーの言語 | Cedar | Rego |
| 採用条件の言語 | Rego と OPA | |
| 固定層の置き場 | formica が開発する製品のリポジトリの .formica。CODEOWNERS と ruleset で人に縛り、CI が main から S3 に置く。採点のベンチマークと基盤の設定は、どの git にも置かない運用者の手元の instance のディレクトリに置く。formica には schema と雛形と例だけを置く | 別の instance のリポジトリ。リポジトリが一つ増え、OSS の製品では固定層を見せられない。ベンチマークまで製品のリポジトリに置く形は、builder に採点の scenario を見せる |
| formica のリポジトリ | private | public |
| エージェントの定義 | formica の CRD。Agent を YAML で書き、operator が Pi Durable の harness の Deployment を作る | コードの中の設定 |
| harness の道具 | Oh My Pi の水準の道具を Pi Durable の extension として作り直す | Oh My Pi を sandbox の中で動かす |
| 長い context | acp-kernel を extension に組み込む | billion-context の proxy |
| 止まらない仕組み | Ralph の考え方を onYield と afterRun の hook で実装する | |
| IaC | Terraform | |

クラスタに formica を入れる順番です。formica の manifest は、External Secrets Operator、KEDA、Agent Sandbox の3つの controller が作る種類を使います。3つとも formica の側では作らず、deploy/crds/third-party/VERSIONS に書いた版を、formica の manifest より先にクラスタへ入れます。版を替えるときは、同じ置き場の CRD も同じ版のものに替えます。tools/check.sh の kubeconform の段は、この CRD で formica の manifest の形を確かめます。

1. Terraform で AWS の資源を作り、人間が Secrets Manager に秘密の値を入れる。
2. External Secrets Operator を external-secrets の namespace に、KEDA を keda の namespace に tools/install/keda-values.yaml の値で、Agent Sandbox の controller と extensions を、VERSIONS の版で入れる。External Secrets Operator の ServiceAccount は Terraform の Pod Identity の関連付けと同じ名前にする。
3. tools/manifests/render.mjs で Terraform の出力と instance の設定を差し込み、出力のディレクトリに manifest を書き出す。
4. 出力の database を kubectl apply -k で入れ、その Job が PostgreSQL に formica の六つの利用者と、持ち主を決めた本番の schema と設定の版の schema と、Temporal の永続化と検索の database を作り終えるのを待つ。formica の本体より先に流すのは、役割の利用者には schema を作らせないからです。Job が終わったら、管理者の秘密を写した formica-database の namespace を消す。
5. 出力のディレクトリそのものを kubectl apply -k で入れる。
6. tools/install/temporal.sh で同じ版の Temporal の server を入れ、役割ごとの namespace に検索の属性を登録する Job が終わるのを待つ。役割の Pod と dispatcher は Temporal の frontend につなぐので、これが無いと起き上がれない。tools/install/deploy.sh は 4 から 6 を順に流す。

設計の元にした一次情報です。

| 出典 | 公開日 | 使ったところ |
|---|---|---|
| [Scaling Managed Agents: Decoupling the brain from the hands](https://www.anthropic.com/research/managed-agents) | 2026-04-08 | session、harness、sandbox の分け方 |
| [Pi Durable](https://github.com/earendil-works/pi/tree/main/packages/durable) | 2026-10-01 | harness の実装 |
| [StrongDM の Software Factory](https://factory.strongdm.ai/) | 2026-02-06 | scenario、satisfaction、twin |
| [AWS Nitro Sandbox on Amazon EKS Blueprints](https://github.com/aws-samples/sample-eks-nitro-sandbox) | | Nitro Sandbox と Agent Sandbox の組み方 |
| [Agent Sandbox](https://github.com/kubernetes-sigs/agent-sandbox) | | Sandbox、SandboxTemplate、SandboxWarmPool、SandboxClaim |
| [just-bash](https://github.com/vercel-labs/just-bash) | | 軽い sandbox |
