固定層は人間が書く唯一の部分なので、書く形式と検証の道具を決めておきます。formica のリポジトリには schema と雛形と例だけを置き、実際に動かすときの中身は別の private な instance のリポジトリに置きます。formica のリポジトリは 2026-11-24 から private ですが、いずれ公開しても holdout の scenario と allowlist の ID が表に出ないよう、この分け方は変えません。

| 対象 | 形式 | 道具 | いつ、どこで評価するか |
|---|---|---|---|
| vision、やらないこと | Markdown | Spec Kit | PM が読む |
| 基本原則 | Markdown | Spec Kit の constitution | PM と planner が読む |
| KPI、予算、WIP の上限 | CUE | CUE | instance の CI と terraform apply で検証して JSON に書き出す。harness はその JSON を読む |
| 信頼ポリシーと権限 | Cedar | cedar-wasm | harness の beforeTool hook で、すべてのツール呼び出しの前に評価する。triage が Issue を受けるときも同じ |
| 各ループの採用条件 | Rego | OPA | ベンチマークのあとに Job で評価し、決定ログを残す |
| QA と judge と triage と PM の prompt。judge と QA は、作業の session の prompt と、仕事を見つける役割の会話の prompt の両方 | Markdown と YAML | Promptfoo | prompt を変えたときに instance の CI で、judge の採点が既知の合否と一致するかを確かめる |
| 評価のルーブリック | YAML と Python | Promptfoo、Inspect AI | judge の scorer として使う |
| rig | YAML と Dockerfile | Inspect AI、Finch | manifest を CUE の schema で検証し、イメージを作る |
| ベンチマーク | JSON と Gherkin | formica の採点する Job、Inspect AI | Outer と Meta の採用を決めるときに採点する Job で流し、Inspect AI で case ごとの点を並べる |
| scenario | Gherkin | Cucumber、Playwright | judge が読み、rig の probe で確かめる。step definition も holdout に入れる |
| 変更の管理 | Git | CODEOWNERS、Rulesets | 固定層の変更にだけ人間のレビューを求める |

Spec Kit の流れは formica の役割にそのまま当てはまります。constitution は人間が固定層に書き、specify は PM、plan と tasks は planner、implement は builder が受け持ちます。ただし Spec Kit の spec の雛形では User Scenarios & Testing が必須の節で、その中に Given、When、Then の Acceptance Scenarios を書きます。これをそのまま使うと、PM が書いた受け入れ条件が builder に渡り、holdout が成り立ちません。formica の spec の雛形からは Acceptance Scenarios を外し、user story、機能要件、成功条件だけを残します。受け入れ条件は QA が Gherkin で書いて holdout に置きます。Gherkin も Given、When、Then の形なので、QA は PM の user story からそのまま書き起こせます。Spec Kit の README には vision のための雛形が見当たらなかったので、vision とやらないことは constitution の隣に Markdown で置きます。

信頼ポリシーには Rego ではなく Cedar を使います。誰が、何を、どれに対してしてよいかという形をそのまま書けるうえ、cedar-wasm を使えば TypeScript で書く harness の中で評価できるからです。EKS の Nitro Sandbox も Pod ごとの制限に Cedar を使っているので、書く言語がそろいます。採用条件はベンチマークの結果を新旧で比べ、採否と理由を返す判断なので、Rego で書いて OPA の決定ログに残します。

Promptfoo と Inspect AI は役割を分けます。Promptfoo は評価する側を試す道具で、judge の prompt が既知の良い run と悪い run を正しく採点できるか、triage が外からの文章に混ざった指示に従わないか、QA が観察できる振る舞いを Gherkin で書くか、judge と QA の役割の会話が自分の番の知らせで決まった道具を呼ぶかを確かめます。試すのは役割が実際に読む指示で、prompt を変えた instance の CI が本物のモデルで流します。formica のリポジトリでは、モデルを呼ばない偽物の provider で設定の形だけを確かめます。ベンチマークを流して採否を決めるのは formica の採点する Job です。固定層の case を formica に流し、judge が固定層の scenario を step definition で確かめた結果から case ごとの点を数え、それを OPA の採用条件に渡します。採否を Inspect AI の Job に分けないのは、採点する Job がすでに固定層のイメージで動き、評価される側の手が届かない場所で点を数えているからです。Inspect AI は、採点する Job が書いた case ごとの点を case ごとの Sample と score にして、人間が log と画面で見比べるのに使います。

formica のリポジトリでは、CODEOWNERS と branch の ruleset で、Meta の改善役が自動で merge してよいと決めたファイルのほかに触る PR は、すべて Code Owner のレビューを待つようにします。自動で merge してよいのは、builder の process でだけ読み込まれる builder の役割と、builder だけが使う道具の拡張のファイルだけで、Meta の採用条件の Rego の automatic と同じにします。守る範囲を一覧にすると、新しいファイルや、ほかの役割の GitHub App のトークンを持つ process が読み込むモジュールが一覧から漏れたときに、Meta が merge の関門や、固定層を IAM で守るという境界を自分で外せるからです。そのため harness は、役割の実装をその役割の process でだけ読み込みます。builder の process はデータベースにも builder だけの利用者でつなぎ、builder の session の行と、builder の名前で始まる作業の session と、builder の session の間の依頼と返事と、builder の session から出た道具の覚え書きのほかは書けません。覚え書きは planner も読むので、ほかの役割の session の名では書けないようにします。停止スイッチも、builder の role のコードの外で確かめます。builder の worker は、決まりを読んだ process の中で書き換えられないよう凍らせた写しを見て、止まっている間は builder の session を開かず、開いているものも手放します。ただし同じ process で動くコードは、その process の中のどんな確かめも迂回できます。わざと止まらないように書かれた builder のコードを確実に止めるのは、人間が builder の Pod を 0 にすることです。Deployment を直接縮めても KEDA がすぐ戻すので、kubectl annotate scaledobject formica-builder -n formica autoscaling.keda.sh/paused-replicas=0 で KEDA ごと止めます。operator は ScaledObject の annotation を書き換えないので、外すまで 0 のままです。停止スイッチだけを入れた間も、開くべき session を数える KEDA の問い合わせはデータベースの中で動き、S3 の固定層を読めないので、builder の Pod は仕事をせずに残ります。重い sandbox は手放した session とともに眠らせるので、残るのは Pod だけです。そうしたコードは Meta の評価で採られる前に、再生で使ったお金と変えた path を採点する Job に数えられます。同じ利用者で全部の表に書けると、judge の作業の session の名前を先に取って偽の返事をしたり、ほかの役割の会話に知らせを装って書いたりできるからです。設定の組み合わせは作るときに確かめます。GitHub の push rulesets でファイルのパスを制限できるのは private と internal のリポジトリだけなので、instance のリポジトリでは push rulesets で固定層のパスへの push そのものを止めます。push rulesets を使えるかは GitHub のプランにもよるので、使えなければ CODEOWNERS と branch の ruleset だけで守ります。formica のリポジトリを公開したあとは、push rulesets に頼れません。どちらのリポジトリでも、formica の GitHub App は bypass の一覧に入れません。formica のリポジトリの CODEOWNERS は .github/CODEOWNERS に、branch の ruleset は .github/rulesets/main.json に置き、CI と採点する Job の formica/scorer の status を merge の条件にします。製品のリポジトリの ruleset の例は fixed-layer/examples/rulesets/product.json に置き、CI と approve を条件にします。2026-11-24 時点では、private のままのこのリポジトリに ruleset を作ろうとすると GitHub が有料のプランを求めて 403 を返すので、ruleset はまだ有効になっていません。プランを変えたら、この JSON をそのまま rulesets の API に渡します。

コンテナのイメージは Dockerfile で書き、手元では Finch でビルドします。Promptfoo は 2026-11-24 時点で OpenAI の一部ですが、README には MIT ライセンスの OSS のまま続くと書かれています。
