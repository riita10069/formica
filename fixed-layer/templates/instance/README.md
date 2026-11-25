# formica の instance のリポジトリの雛形

formica を動かす人間が持つ private なリポジトリの形です。固定層は `.formica/` の下に置き、formica のリポジトリの `fixed-layer/examples` と同じ構成にします。harness は固定層の S3 の bucket から、ここと同じ key で読みます。

```
.formica/
  vision.md                  PM が読む。何を作り、何を作らないか
  constitution.md            PM と planner と judge が読む基本原則
  tenets.md                  judge が最終確認で読む信条。formica の docs/tenets.md と同じもの
  rules.cue                  KPI、予算、WIP、allowlist、人間の承認が要るパス、web で読んでよいサイト。CI が rules.json に書き出す
  prices.json                モデルの単価。予算の計算に使う
  policy/trust.cedar         信頼ポリシー。役割ごとの道具と、誰の依頼を受けるか
  prompts/                   triage、pm、qa、qa-colleague、judge、judge-colleague の prompt
  rigs/<owner>__<repo>.json  製品ごとの確かめと、builder と judge が流す動作確認の手順 (playbook)
  adoption/                  Outer と Meta の採用条件の Rego と、その試験
  benchmark/                 採用を決めるベンチマークの case、製品の雛形、採点の scenario
  promptfoo/                 prompt を変えたときに流す評価
  inspect/                   ベンチマークの点を並べて見る Inspect AI の task
  rulesets/                  製品のリポジトリに入れる GitHub の ruleset
.github/
  CODEOWNERS                 .formica/ の変更は人間の Code Owner の承認を要る
  workflows/fixed-layer.yml  検証して、main に入ったら apply role で S3 に置く
```

`benchmark/scenarios/` は holdout です。固定層の bucket の policy が、採点する Job のほかには読ませません。

置くのは formica のリポジトリの `terraform/fixed-layer` の module です。rules.cue、Rego の試験、promptfoo、inspect、rulesets は harness が読まないので置きません。

```
terraform -chdir=formica/terraform/fixed-layer init -backend-config=fixed-layer.tfbackend
terraform -chdir=formica/terraform/fixed-layer apply \
  -var source_dir=$PWD/.formica -var fixed_bucket=<buckets.fixed> -var apply_role_arn=<fixed_layer_apply_role>
```
