# formica の instance のリポジトリの雛形

formica を動かす人間が持つ private なリポジトリの形です。固定層は `.formica/` の下に置き、formica のリポジトリの `fixed-layer/examples` と同じ構成にします。harness は固定層の S3 の bucket から、ここと同じ key で読みます。

```
.formica/
  vision.md                  PM が読む。何を作り、何を作らないか
  constitution.md            PM と planner と judge が読む基本原則
  tenets.md                  formica の信条。formica の docs/tenets.md と同じもの。どの役割も最初に読む
  tenets/<owner>__<repo>.md  formica が開発する製品ごとの信条。allowlist の製品には必ず書く。どの役割も役割の指示より先に守る
  rules.cue                  KPI、予算、WIP、allowlist、人間の承認が要るパス、web で読んでよいサイト。CI が rules.json に書き出す
  prices.json                モデルの単価。予算の計算に使う
  policy/trust.cedar         信頼ポリシー。役割ごとの道具と、誰の依頼を受けるか
  prompts/                   triage、pm、qa、qa-colleague、judge、judge-colleague の prompt
  rules/                     書き込みの決まり。合う中身を書こうとしたら、止めるか注意を足す
  rigs/<owner>__<repo>.json  製品ごとの確かめ方。pool、env、services、単体と結合の checks、launch、probes、playbook、探索の charter
  playbooks/<owner>__<repo>/ rig の files が sandbox に入れる結合テストと E2E の script、周りの部品の twin、データ、手作業のテストの手順書
  adoption/                  Outer と Meta の採用条件の Rego と、その試験
  benchmark/                 採用を決めるベンチマークの case、製品の雛形、採点の scenario
  promptfoo/                 prompt を変えたときに流す評価
  inspect/                   ベンチマークの点を並べて見る Inspect AI の task
  rulesets/                  製品のリポジトリに入れる GitHub の ruleset
sandbox/
  Dockerfile                 製品ごとの sandbox のイメージ。formica の sandbox のイメージを土台にし、DB やブラウザを足す
deploy/instance.json         formica の manifest に渡す instance の設定。pools に製品ごとの sandbox のイメージを書く
.github/
  CODEOWNERS                 .formica/ の変更は人間の Code Owner の承認を要る
  workflows/fixed-layer.yml  検証して、main に入ったら apply role で S3 に置く
```

tenets はどの役割の system prompt にも最初の節として入り、役割の指示、spec、plan、レビューより優先します。どのループも固定層に書けないので、tenets を変えられるのは、CODEOWNERS で人間の承認を求めた instance のリポジトリの PR だけです。エージェントは変えたほうがよいと考えたら Issue で提案するだけで、変わったものとして動きません。製品のリポジトリの中の tenets.md に触る PR も、judge は approve せず人間の Code Owner に回します。

builder と judge は、コードを読むのではなく、本物の環境で動かして確かめます。そのための sandbox の中身は、製品ごとに rig で注入します。checks には sandbox の中ですぐに流れる単体テストと型検査を、services には製品が頼る DB や外部サービスの twin を、launch と probes と playbook には製品を利用者と同じ入り口から端から端まで動かす手順を書きます。Web アプリなら HTTP の probe とブラウザの試験を、API なら HTTP の probe を、CLI なら exec の probe を使います。toolchain や DB やブラウザが要る製品は、sandbox/Dockerfile のように formica の sandbox のイメージから製品用のイメージを作り、deploy/instance.json の pools に `"web": "<image>:<tag>"` と書きます。formica の render.mjs が、builder、judge、採点、評価のすべての sandbox の namespace に、formica の雛形を写して同じ名前の pool を足すので、rig の pool に名前を書けば選べます。例は fixed-layer/examples/rigs/acme__store-web.json です。

`benchmark/scenarios/` は holdout です。固定層の bucket の policy が、採点する Job のほかには読ませません。

CI の二つの AWS の role は、GitHub の OIDC の信頼を次のとおりに絞って作ります。PR の run はその PR の head の workflow のファイルで動くので、書き込める協力者は fixed-layer.yml を書き換えた PR で、merge の前にどの手順でも流せます。workflow のファイルで守ることはできず、守るのは role の信頼の条件です。

- `vars.FIXED_LAYER_CI_ROLE` は、`token.actions.githubusercontent.com:sub` を `repo:<owner>/<instance>:environment:fixed-layer` に、`aud` を `sts.amazonaws.com` に限ります。GitHub の environment `fixed-layer` は deployment branch を `main` だけにし、人の reviewer を求めます。この role にできるのは、固定層の apply role を引き受けることと、state の bucket を読み書きすることだけです。
- `vars.PROMPT_EVAL_ROLE` は PR の run が使うので、Bedrock のモデルを呼ぶことのほかは許しません。S3 にも固定層の apply role にも届かないようにします。

固定層を S3 に置くのは infra/fixed-layer の root で、formica の `terraform/fixed-layer` の module を版の ref で読みます。rules.cue、Rego の試験、promptfoo、inspect、rulesets は harness が読まないので置きません。.formica の PR が main に入ると、.github/workflows/fixed-layer.yml がその版の formica のイメージで確かめてから、apply role で置きます。

このリポジトリは formica の harness のイメージの init で作ります。formica のリポジトリは clone も fork もしません。始め方は formica の docs/getting-started.md にあります。

```
infra/                       formica の Terraform の module を版の ref で読む root と、bootstrap と fixed-layer の root
scripts/                     cluster.sh、kube-tunnel.sh、mirror-images.sh、deploy.sh、dev-secrets.mjs。その版のイメージから写したもの
.formica-version             formica の版と、release のイメージの置き場
```
