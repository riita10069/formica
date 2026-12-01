formica を自分の Project に当てる手順です。formica のリポジトリは clone も fork もしません。formica は版ごとの配布物として使います。自分の側に置くのは二つで、固定層は formica が開発する製品のリポジトリの .formica に、AWS の基盤の設定と採点のベンチマークは運用者の手元の instance のディレクトリに置きます。formica のための別のリポジトリは作りません。

| 置き場 | 持ち主 | 中身 |
|---|---|---|
| formica のリポジトリ | formica の開発者 | formica の本体。版の tag を打ち、イメージと Terraform の module を配る。formica の不具合の Issue が集まる |
| formica の release のイメージ | formica の開発者 | harness、sandbox、operator のイメージ。harness のイメージには、その版の manifest、固定層の schema と例と雛形、導入の script が入る |
| 製品のリポジトリ | 製品の持ち主 | 製品のコードと、.formica の固定層、.formica-version、固定層を確かめて S3 に置く CI、固定層を人に縛る CODEOWNERS。formica の役割の GitHub App が Issue と PR で関わる。製品が二つ以上なら、一つ目の製品のリポジトリの .formica が全部の製品の固定層を持つ |
| instance のディレクトリ | formica を動かす人 | infra の Terraform の root、deploy/instance.json、導入の script、製品の sandbox の Dockerfile、採点のベンチマーク。どの git のリポジトリにも置かない。Terraform の state は S3 に置く |

固定層を製品のリポジトリに置いても、builder は自分を採点する基準を変えられません。harness が読むのは S3 の固定層で、そこに置けるのは main に入ったあとの固定層の CI だけです。judge は .formica に触る PR を approve せず人の Code Owner に回します。採点のベンチマークは builder が読める製品のリポジトリには置かず、instance のディレクトリから運用者が置きます。理由は fixed-layer.md にあります。

instance のディレクトリには、AWS のアカウントの構成、Terraform の変数、採点の scenario のように、OSS のリポジトリに出しにくいものだけを置きます。state は S3 にあり、scripts/ はその版のイメージから作り直せるので、手元で失って困るのは infra の変数とベンチマークです。大事なら、手元の別の場所に写しておきます。

formica を clone しないので、formica の版を上げるときは、二つの .formica-version と infra/main.tf の ref を書き換えるだけで済みます。どちらの置き場にも formica のコードの写しは無く、formica の側の直しはそのまま次の版で届きます。formica を fork して手で直すと、その直しは formica の Harness Improvement Loop にも、ほかの instance にも届きません。formica の不具合は、triage が formica のリポジトリに Issue として立てます。

始める前に用意するものは次のとおりです。

| もの | 決めること |
|---|---|
| AWS のアカウント | EKS Auto Mode と Nitro Sandbox と Bedrock が使えるリージョン。Bedrock のモデルの TPM の quota を Service Quotas で確かめておく |
| GitHub の organization か利用者 | 製品のリポジトリを持ち、役割の GitHub App を入れる |
| 製品のリポジトリ | formica に開発させるもの。一つから始める。固定層を守る ruleset は、GitHub の無料のプランでは public のリポジトリにしか作れないので、無料のプランなら public にする |
| 人間の Code Owner | 固定層と tenets の変更を承認する人。formica のエージェントは固定層を書き換えられない |
| 手元の道具 | aws、terraform、kubectl、helm、jq、envsubst (gettext)、node、finch、gh |

一つ目に、手元に空の instance のディレクトリを作り、formica の版のイメージで雛形を書き出します。製品のリポジトリの checkout と、不具合を報告する formica のリポジトリを渡します。固定層の変更を承認する人を --code-owner に、@user か @org/team で渡します。

```
gh repo clone acme/web ~/src/acme/web
mkdir ~/formica-acme && cd ~/formica-acme
sudo finch run --rm -u "$(id -u)" -v "$PWD:/out" -v ~/src/acme/web:/product ghcr.io/riita10069/formica/harness:<版> \
  init /out --product-dir /product --products acme/web --formica-repo riita10069/formica --org acme --code-owner @acme/formica-maintainers \
  --version <版> --registry ghcr.io/riita10069/formica
```

init は二つの場所に書き出します。製品のリポジトリには、その版の例から始まる .formica と、製品ごとの rig の下書きと、製品と formica のリポジトリを載せた allowlist と、.formica-version と、固定層を確かめて反映する .github/workflows/formica-fixed-layer.yml と、固定層を Code Owner に縛る .github/CODEOWNERS の行を書きます。CODEOWNERS がもうあれば、後ろに固定層の行を足します。instance のディレクトリには、formica の Terraform の module を版の ref で読む infra の root と、bootstrap と benchmark の root、イメージの tag を版にそろえた deploy/instance.json、導入の script、製品の sandbox の Dockerfile、例の case を写した benchmark/ を書きます。製品のリポジトリの書き出しは、PR にして Code Owner が承認します。

二つ目に、固定層を自分の製品に合わせて書きます。どれも人間が書き、製品のリポジトリの PR で人間の Code Owner が承認します。

| ファイル | 書くこと |
|---|---|
| .formica/tenets/<owner>__<repo>.md | 製品の信条。どの役割も、役割の指示より先に守る。書くまで formica はその製品の仕事を始めない |
| .formica/vision.md と constitution.md | 何を作り、何を作らないか。基本原則 |
| .formica/rules.cue | allowlist の人と Slack の channel、KPI、予算、WIP、人間の承認が要るパス、web で読んでよいサイト、scaling の上限。scaling.models には Service Quotas の TPM を書く |
| .formica/rigs/<owner>__<repo>.json | 製品の確かめ方。単体と結合の checks、services、launch、probes、playbook、探索の charter。書き方は fixed-layer.md と、例の rigs と playbooks |
| .formica/playbooks/<owner>__<repo>/ | rig の files が sandbox に入れる script とデータと手作業のテストの手順書 |
| instance のディレクトリの benchmark/cases.json と fixture と scenario | 製品ごとに一つ以上の、Outer Loop が評価で流す Issue と、その製品の雛形のリポジトリと採点の scenario。init は例の acme/shop の case を写すので、製品の名前で書き直す。製品に case が無いと、その製品の回帰 scenario が数に入らず、Outer Loop はどの候補も採らない。builder に読ませないので、製品のリポジトリには置かない |
| instance のディレクトリの sandbox/Dockerfile | 製品の toolchain と DB を足した sandbox のイメージ。formica の sandbox のイメージを土台にする |

書いたら、その版のイメージで確かめます。--benchmark に instance のディレクトリを渡すと、ベンチマークの case が足りているかも確かめます。製品のリポジトリの PR の CI は、ベンチマークを持たないので、--benchmark を付けずに流します。

```
sudo finch run --rm -u "$(id -u)" -v ~/src/acme/web/.formica:/work -v "$PWD:/instance" ghcr.io/riita10069/formica/harness:<版> \
  validate-fixed-layer /work --formica-repo riita10069/formica --benchmark /instance
```

三つ目に、AWS の基盤を Terraform で作ります。instance のディレクトリで、state の bucket を infra/bootstrap で作り、その名前を infra/backend.tfbackend に書いてから、infra を apply します。bootstrap の state だけは手元に置き、ほかの root の state はこの bucket に置くので、instance のディレクトリを失っても基盤の state は残ります。EKS の API は private で、操作は Session Manager の踏み台を通します。

```
terraform -chdir=infra/bootstrap init && terraform -chdir=infra/bootstrap apply
cp infra/backend.tfbackend.example infra/backend.tfbackend   # bucket を書く
cp infra/terraform.tfvars.example infra/terraform.tfvars       # 管理者と push と固定層の apply の principal を書く
terraform -chdir=infra init -backend-config=backend.tfbackend && terraform -chdir=infra apply
terraform -chdir=infra output -json > outputs.json
```

四つ目に、formica の版のイメージを自分の ECR に写し、製品の sandbox のイメージを作ります。

```
scripts/mirror-images.sh outputs.json ghcr.io/riita10069/formica <版>
```

sandbox は builder と judge が製品を動かす場所なので、中身は作るものによって変わります。Node の Web アプリなら Node と DB、Go の API なら Go の toolchain、Python のバッチなら Python と依存の native なライブラリが要ります。formica はこれを知らないまま、どの製品でも同じやり方で確かめます。製品に合わせた中身は、次の四つの場所から注入します。

| 注入する場所 | 置くもの | いつ効くか |
|---|---|---|
| instance のディレクトリの sandbox/Dockerfile | 製品の toolchain、DB、queue、ブラウザの試験の runner のように、どの run でも同じ道具 | イメージを作り直して deploy.sh を流したとき |
| deploy/instance.json の pools | 作ったイメージと、その雛形の名前 | deploy.sh を流したとき |
| 製品のリポジトリの .formica/rigs/<owner>__<repo>.json | どの pool を使うか、setup、services、checks、launch、probes、playbook | 固定層が S3 に置かれたとき。再起動は要らない |
| 製品のリポジトリの .formica/playbooks/<owner>__<repo>/ | 結合テストと E2E の script、twin、テストのデータ、手作業の手順書 | 固定層が S3 に置かれたとき |

sandbox/Dockerfile は、formica の sandbox のイメージを土台にします。土台には、sandbox の中で命令を受ける sandboxd、builder と judge が歩き回る Chromium と browserd、git、権限を持たない利用者、package の registry の proxy だけに出る設定が入っています。製品のための道具だけを足し、USER は最後に 10001 に戻します。

```
sudo finch build --build-arg FORMICA_SANDBOX=<ECR の sandbox>:<版> -t <ECR>/acme/web-sandbox:1 sandbox
sudo finch push <ECR>/acme/web-sandbox:1
```

作ったイメージは deploy/instance.json の pools に、雛形の名前と一緒に書きます。tag は書き換えられない値にし、latest は使えません。

```json
{
  "pools": {
    "web": "<ECR>/acme/web-sandbox:1",
    "api": "<ECR>/acme/api-sandbox:3"
  }
}
```

deploy.sh は pools の一つずつについて、formica の node の雛形を写して名前とイメージだけを替えた SandboxTemplate と SandboxWarmPool を、すべての sandbox の namespace に足します。隔離の runtime、node の選び方、registry の proxy だけに出る設定は formica の雛形のまま引き継ぐので、製品のイメージが隔離を弱めることはありません。製品の rig は pool でこの名前を選びます。rig が無い仕事は、Agent の YAML の sandbox.pool の雛形を使います。toolchain の違う製品が二つあれば pool を二つ作り、同じ toolchain の製品は一つの pool を分け合えます。

イメージに入れるか、rig の setup で入れるかは、変わる速さで分けます。toolchain と DB の版のように製品のリポジトリの外で決まるものはイメージに入れ、package.json や go.mod のようにリポジトリの中で決まる依存は、新しい sandbox で一度だけ流れる setup で入れます。setup の package は registry の proxy から取ります。評価の sandbox は registry の proxy にも出られないので、ベンチマークと再生で動かす製品の toolchain は、必ずイメージに入れておきます。

toolchain の版を上げるときは、sandbox/Dockerfile を直して新しい tag でイメージを作り、pools の tag を書き換えて deploy.sh を流します。新しく取る sandbox から新しいイメージになります。

五つ目に、役割ごとの GitHub App を作り、製品のリポジトリと formica のリポジトリに入れます。formica は既定では、events.md と architecture.md に書いたとおり、CloudWatch のほかは cluster の中の mock の上で動きます。本物の GitHub につなぐときは、次の三つを変えます。

| 変えるところ | 中身 |
|---|---|
| infra/terraform.tfvars | allowed_domains に api.github.com、github.com、uploads.github.com を足し、enable_public_webhooks を true にして、webhook の Lambda の zip を webhook_lambda_zip に渡す。GitHub の webhook を受ける公開の口は、URL の key を確かめる authorizer と、本文の署名を確かめる Lambda の二段で、key の無い要求は Lambda を呼ばずに 401 で、署名の無い要求は Lambda が 401 で断る |
| deploy/instance.json | github を real にする。deploy.sh の render が、認証の proxy の行き先を本物の GitHub に替え、GitHub の名前だけを通す egress の proxy を足し、認証の proxy の Pod だけをそこに出す。役割の harness は今までどおり認証の proxy に名乗るだけで、外へは出ない。一つの App を使うなら githubApp に App の slug を書く。githubRepositories に formica が働くリポジトリの名前を owner を付けずに並べると、App が owner のすべてのリポジトリに入れられていても、installation の token はそこにしか届かない |
| Secrets Manager | 役割ごとの `<name>/github-<役割>` に、App の app-id と app-private-key を置き、`<name>/webhooks` の github に webhook の秘密を、url-key に webhook の URL に付ける鍵を置く。apps.mjs が乱数で作って置く |

App は、formica のイメージの tools/github-apps/apps.mjs で、GitHub の App manifest の流れで作ります。page が書き出す URL をブラウザで開いて役割ごとのボタンを押すと、GitHub が App を作って code を返すので、convert でその code を App の鍵に替えます。鍵も webhook の秘密も画面には出さずに Secrets Manager に書き、権限は trust.md の表どおりになります。webhook は triage の App にだけ付け、同じ出来事を二度受けません。

```
node tools/github-apps/apps.mjs page <name> acme/web https://<webhook の API Gateway>/webhooks/github   # ブラウザで開く URL
node tools/github-apps/apps.mjs convert <name> <役割> <code>                                          # 役割ごとに流す
```

page は url-key を用意して、App の webhook の URL に ?key= として付けます。もう作ってある App を使うときは、App の設定の page で秘密鍵を作って pem を落とし、adopt に渡します。adopt は鍵をすべての役割の秘密に置き、App の webhook の URL と秘密を GitHub の API で formica のものに書き換えるので、App を作り直さずに済みます。

```
node tools/github-apps/apps.mjs adopt <name> <App の ID> <秘密鍵の pem> https://<webhook の API Gateway>/webhooks/github
```

作った App は、それぞれの install の URL から製品のリポジトリに入れます。installation の ID は、App が一つのリポジトリにだけ入っていれば認証の proxy が自分で見つけます。

App ごとの権限は trust.md の表に合わせ、どの App にも読み取りを与えます。製品のリポジトリでは、builder の App に contents と pull requests と issues の書き込みを、judge の App に pull requests のレビューと commit statuses の書き込みを、planner、QA、triage、PM の App に issues の書き込みを与えます。formica のリポジトリでは、triage の App に issues の書き込みを、Meta の App に contents と pull requests の書き込みを、採点する Job の App に commit statuses の書き込みを与えます。Outer の App には、改善を待つ Issue のあるリポジトリの issues の書き込みを与えます。connector が受ける App には、CI の結果を知らせる check suite と、Dependabot alerts、Code scanning alerts、Secret scanning alerts の webhook と、それを読むだけの checks と security events の権限も与えます。triage は alert を Issue にします。App の鍵と webhook の秘密は Secrets Manager に置き、External Secrets Operator が認証の proxy の Pod と webhook の Lambda にだけ写します。Aurora の利用者のパスワードと接続の URL は人が決める値ではないので、node scripts/dev-secrets.mjs outputs.json --database-only で、まだ無い値だけを乱数で入れます。値は表示されません。製品のリポジトリには、.formica/rulesets の ruleset を入れ、judge の App の formica/judge の status と CI がそろった PR だけを merge させます。ruleset は approve の数を求めません。一つの App ですべての役割を動かすと、judge は builder と同じ名になり、GitHub は自分の PR への approve を断るので、judge は判定を印にした COMMENT のレビューと status で残します。役割ごとの App でも、merge を決めるのは同じ status です。前の版の ruleset を入れている製品は、pull_request の規則の required_approving_review_count を 0 にします。製品のリポジトリの .github/CODEOWNERS には、rules.json の humanReview にその製品で書いたパスと、どの場所の tenets.md も、人間の Code Owner の名前で書きます。judge はそのファイルに触る PR を approve せずに人間に回し、ruleset は Code Owner のレビューを求めるので、Code Owner が approve するまで merge されません。CODEOWNERS にほかのパスを書くと、そのパスの PR はどれも人間を待つことになります。製品のリポジトリの既定の branch は main にします。planner は main から plan を立て、builder は main への PR を出し、judge は main の CODEOWNERS を読むからです。judge は main の CODEOWNERS を読み、人に回すファイルを覆っていなければ、formica/judge の status を失敗にして止め、CODEOWNERS に足すよう PR に書きます。

六つ目に、cluster に入れます。踏み台の tunnel を開き、External Secrets Operator、KEDA、Agent Sandbox を入れてから、その版の manifest を書き出して入れます。deploy.sh は、まず database の Job で Aurora の利用者と schema と Temporal の database を作り、終わったら管理者の秘密を写した formica-database の namespace を消します。そのあと manifest を入れ、同じ版の Temporal の server を temporal.sh で入れ、役割ごとの namespace に検索の属性が登録されるまで待ちます。版を上げるときも deploy.sh が Temporal を同じ版に上げます。

```
scripts/kube-tunnel.sh outputs.json &
scripts/cluster.sh
scripts/deploy.sh outputs.json
kubectl --context formica get agents.formica.dev -n formica
```

ACK の Bedrock の controller も agents という名前の resource を入れるので、kubectl では group まで書いた agents.formica.dev で指します。instance の disabledRoles に書いた役割の Agent は、deploy.sh が消します。

七つ目に、固定層を反映します。製品のリポジトリの .formica の PR が main に入ると、.github/workflows/formica-fixed-layer.yml が固定層の apply role で S3 に置きます。役割は一分ごとに固定層を読み直すので、formica を起動し直す必要はありません。CI が使う二つの AWS の role と、repository の変数は、次のとおりに作ります。PR の run は PR の head の workflow のファイルで動くので、書き込める協力者は workflow を書き換えた PR で、merge の前にどの手順でも流せます。workflow のファイルで守ることはできず、守るのは role の信頼の条件です。

role の信頼の条件は、Terraform の fixed_layer_repos に書いたリポジトリの OIDC の sub に合わせます。GitHub が immutable な subject を使うリポジトリでは、sub は `repo:<owner>@<owner の ID>/<製品>@<repo の ID>:...` になります。`gh api repos/<owner>/<製品>/actions/oidc/customization/sub` の sub_claim_prefix に出る形をそのまま、`repo:` を外して fixed_layer_repos に書きます。名前を変えたリポジトリや、消して同じ名前で作り直したリポジトリの run には、role を渡しません。

| 変数 | 中身 |
|---|---|
| FIXED_LAYER_CI_ROLE | GitHub の OIDC の `token.actions.githubusercontent.com:sub` を `repo:<owner>/<製品>:environment:fixed-layer` に、`aud` を `sts.amazonaws.com` に限った role。できるのは、固定層の apply role を引き受けることと、state の bucket を読み書きすることだけ。GitHub の environment `fixed-layer` は deployment branch を `main` だけにし、人の reviewer を求める |
| PROMPT_EVAL_ROLE | PR の run が prompt を本物のモデルで確かめるのに使う role。Bedrock のモデルを呼ぶことのほかは許さず、S3 にも固定層の apply role にも届かない |
| FIXED_LAYER_APPLY_ROLE、FIXED_BUCKET、STATE_BUCKET、AWS_REGION | infra の output の fixed_layer_apply_role と buckets.fixed、bootstrap の state の bucket、リージョン |

製品のリポジトリには、固定層の branch の ruleset も入れます。.formica/rulesets の JSON の App の ID を置き換え、rulesets の API に渡します。ruleset は Code Owner のレビューと judge の status を merge の条件にし、固定層に触る PR を人が承認するまで止めます。

採点のベンチマークは、運用者が instance のディレクトリから置きます。固定層の apply role を引き受けられる principal で、infra/benchmark を apply します。benchmark/** のほかには触れないので、製品のリポジトリの CI が置いた固定層は消えません。ベンチマークを変えたときも同じ命令で置き直します。

```
terraform -chdir=infra/benchmark init -backend-config=backend.tfbackend -backend-config="key=fixed-layer/benchmark.tfstate"
terraform -chdir=infra/benchmark apply -var fixed_bucket=<buckets.fixed> -var apply_role_arn=<fixed_layer_apply_role>
```

八つ目に、製品のリポジトリに Issue を一つ立てます。triage が受け、PM が spec を書き、planner が計画を立てて formica:planned を付け、QA が受け入れの scenario を書き、builder が sandbox で作って確かめて PR を出し、judge が自分の sandbox で確かめて approve します。人間は Issue と PR とレビューと Slack で関わり、エージェントに直接 prompt を書きません。

版を上げるときは、instance のディレクトリの .formica-version と deploy/instance.json の tag と infra/main.tf の ref を新しい版にし、まず新しい版のイメージの refresh-scripts で scripts/ をその版の導入の script に書き直します。deploy/instance.json と benchmark/ には触れません。製品のリポジトリの .formica-version も、PR で新しい版にします。

```
sudo finch run --rm -u "$(id -u)" -v "$PWD:/out" ghcr.io/riita10069/formica/harness:<新しい版> refresh-scripts /out
```

固定層の .formica は init のときに一度だけ写したもので、版を上げても書き換わりません。validate-fixed-layer は形が読めるかしか見ないので、新しい版の固定層の例に足された決まりは、自分の .formica に手で写します。たとえば GitHub の security の alert を Issue にする版では、.formica/policy/trust.cedar の systems-create-fix-and-investigation の permit に `Formica::System::"github-security"` を足します。足さなければ、alert は triage に届いても候補を作れず、どの alert も Issue になりません。

そのあと validate-fixed-layer、terraform apply、mirror-images.sh、dev-secrets.mjs の --database-only、deploy.sh の順に流します。新しい版が Aurora の利用者を足していれば、dev-secrets.mjs がそのパスワードだけを足し、deploy.sh が流す database の Job がその利用者を Aurora に作ります。deploy.sh は、パスワードがそろっていなければ cluster に何も入れずに止まります。固定層の schema が変わった版では、validate-fixed-layer が直すところを示します。Aurora の表の形を古い版が使えない形に変える版もあります。v11 の migration は mailbox の id を宛先の session ごとに数えるよう主キーを変え、古い版の Pod はそのあと mailbox に書けなくなります。表全体で一つの id を残すと、自分の session にしか書けない役割がほかの役割の知らせを止められるので、古い形と並べられる形にはしていません。そうした版に上げるときは、役割の ScaledObject に paused-replicas の 0 を付け、dispatcher を 0 にして古い Pod が session を手放すのを待ってから deploy.sh を流し、新しい Pod が動いてから外します。v11 より前の版へ戻すときは、mailbox に同じ id が二つ無いことを確かめてから、主キーを id だけに戻し、schema_migrations から 11 の行を消します。formica が壊れたら、triage が出会った人の目で formica のリポジトリに Issue を立てます。人間が気づいたときも、同じ formica のリポジトリに Issue を立てます。
