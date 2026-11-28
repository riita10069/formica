# formica の instance のディレクトリ

formica を動かす運用者が手元に持つディレクトリです。どの git のリポジトリにも置きません。AWS のアカウントの構成、Terraform の変数、採点のベンチマークのように、OSS のリポジトリに出しにくいものだけを持ちます。固定層は、それを持つ製品のリポジトリの `.formica/` にあります。Terraform の state は S3 の bucket に置くので、このディレクトリを失っても state は残ります。版ごとに書き直されるもの (scripts/) は、その版のイメージの refresh-scripts で作り直せます。

```
infra/                 formica の Terraform の module を版の ref で読む root。state は infra/bootstrap が作る S3 の bucket に置く
  bootstrap/           state の bucket を作る root。最初に一度だけ apply する
  benchmark/           benchmark/ を固定層の bucket に置く root。benchmark/** だけを置き、製品のリポジトリの .formica には触れない
deploy/instance.json   formica の manifest に渡す instance の設定。pools に製品ごとの sandbox のイメージを書く
scripts/               cluster.sh、kube-tunnel.sh、mirror-images.sh、deploy.sh、dev-secrets.mjs。その版のイメージから写したもの
sandbox/Dockerfile     製品ごとの sandbox のイメージ。formica の sandbox のイメージを土台にし、DB やブラウザを足す
benchmark/             採用を決めるベンチマークの case、製品の雛形、採点の scenario
.formica-version       cluster に入れる formica の版と、release のイメージの置き場。deploy.sh と mirror-images.sh が読む
```

固定層を持つ製品のリポジトリにも `.formica-version` があり、そちらは固定層の CI が確かめに使う版です。版を上げるときは両方を書き換えます。

`benchmark/scenarios/` は holdout です。builder が読めるリポジトリには置かず、固定層の bucket の policy が採点する Job のほかには読ませません。ベンチマークを変えたら、`terraform -chdir=infra/benchmark apply` で置き直します。

このディレクトリは formica の harness のイメージの init で作ります。formica のリポジトリは clone も fork もしません。始め方は formica の docs/getting-started.md にあります。
