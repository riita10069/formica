# formica の固定層

formica がこのリポジトリを開発するときに、人間だけが書く層です。どのループのエージェントもここを書き換えられません。`.github/CODEOWNERS` が、ここへの変更に人間の Code Owner の承認を求め、judge もここに触る PR を approve せずに人に回します。main に入ると `.github/workflows/formica-fixed-layer.yml` がその版の formica のイメージで確かめ、apply role で固定層の S3 の bucket に置きます。harness は bucket から読むだけで、PR の中のここの書き換えは採点に効きません。構成は formica のリポジトリの `fixed-layer/examples` と同じです。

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
  lint/                      置かなくてもよい。PM の spec、planner の plan、judge の tenets の指摘を確かめる Rego と、その試験
  promptfoo/                 prompt を変えたときに流す評価
  inspect/                   ベンチマークの点を並べて見る Inspect AI の task
  rulesets/                  製品のリポジトリに入れる GitHub の ruleset
.formica-version             formica の版と、release のイメージの置き場
```

採点に使うベンチマークの case と scenario は、ここに置きません。builder はこのリポジトリを読めるので、ここに置くと採点の scenario を builder に見せてしまいます。ベンチマークは運用者の手元の instance のディレクトリにあり、運用者がそこから固定層の bucket に置きます。

tenets はどの役割の system prompt にも最初の節として入り、役割の指示、spec、plan、レビューより優先します。tenets を変えられるのは、人間の Code Owner が承認したこのリポジトリの PR だけです。エージェントは変えたほうがよいと考えたら Issue で提案するだけで、変わったものとして動きません。

builder と judge は、コードを読むのではなく、本物の環境で動かして確かめます。そのための sandbox の中身は、製品ごとに rig で注入します。checks には sandbox の中ですぐに流れる単体テストと型検査を、services には製品が頼る DB や外部サービスの twin を、launch と probes と playbook には製品を利用者と同じ入り口から端から端まで動かす手順を書きます。toolchain や DB が要る製品は、instance のディレクトリの sandbox/Dockerfile から製品用のイメージを作り、deploy/instance.json の pools に書きます。

CI の二つの AWS の role の信頼の条件と、守り方は formica の docs/fixed-layer.md にあります。
