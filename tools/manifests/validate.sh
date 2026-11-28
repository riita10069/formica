#!/usr/bin/env bash
# deploy の manifest と operator の CRD を kubeconform で確かめる。組み込みの型は Kubernetes 1.36 の schema で、
# CRD は CRD の YAML から書き出した schema で、どちらも知らない欄を許さずに見る。
set -euo pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
schemas=$(mktemp -d)
rendered=$(mktemp -d)
trap 'rm -rf "$schemas" "$rendered"' EXIT
# manifest の ${NAME} に、例の Terraform の出力と instance の設定から値を差し込み、差し込んだあとの形を確かめる。
node "$root/tools/manifests/render.mjs" "$root/tools/manifests/terraform-output.example.json" "$root/deploy/instance.example.json" "$rendered" >/dev/null
node "$root/tools/manifests/crd-schemas.mjs" "$schemas" "$root/operator/config/crd/"*.yaml "$root/deploy/crds/third-party/"*.yaml
# operator が使う CRD と、deploy に置いた CRD が同じであること。
diff -q "$root/operator/config/crd/formica.dev_agents.yaml" "$root/deploy/operator/crd.yaml"
diff -q "$root/operator/config/rbac/role.yaml" "$root/deploy/operator/role.yaml"
# CustomResourceDefinition そのものの schema は kubeconform の schema の置き場に無いので、ここでは見ない。
# CRD は operator の統合テストで本物の kube-apiserver に入れて確かめている。
# deploy の下のディレクトリは、置き忘れが出ないよう一覧を書かずに、差し込んだあとの全部を見る。
kubeconform -strict -summary -kubernetes-version 1.36.0 -skip CustomResourceDefinition,Kustomization \
  -schema-location default \
  -schema-location "$schemas/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json" \
  $(find "$rendered" -mindepth 1 -maxdepth 1 -type d ! -name crds | sort) "$root/operator/config"

# わざと壊した manifest は拒まれなければならない。schema が緩んで何でも通るようになっていないことを確かめる。
for bad in "$root/tools/manifests/invalid/"*.yaml; do
  if kubeconform -strict -kubernetes-version 1.36.0 -schema-location default \
    -schema-location "$schemas/{{.Group}}/{{.ResourceKind}}_{{.ResourceAPIVersion}}.json" "$bad" >/dev/null 2>&1; then
    echo "kubeconform accepted the broken manifest $bad" >&2
    exit 1
  fi
done
echo "broken manifests were rejected"
