#!/usr/bin/env bash
# formica の manifest を、.formica-version に書いた版のイメージで書き出し、cluster に入れる。formica のリポジトリは手元に持たない。
# EKS の API は private なので、scripts/kube-tunnel.sh で踏み台を通した kubectl の context (formica) から流す。
# 使い方: scripts/deploy.sh <terraform output -json の結果>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
cd "$(dirname "$0")/.."
outputs=$1
version=$(sed -n 1p .formica-version)
registry=$(sed -n 2p .formica-version)
out=$(mktemp -d)
trap 'rm -rf "${out}"' EXIT
# cluster に何かを入れる前に、Aurora の利用者のパスワードがそろっているかを確かめる。足りないまま入れると、database の Job が
# 秘密を読めずに止まり、新しい operator と dispatcher だけが入って Temporal の無い cluster になる。
name=$(jq -r .name.value "${outputs}")
region=$(jq -r .region.value "${outputs}")
if ! aws --region "${region}" secretsmanager get-secret-value --secret-id "${name}/database-roles" --query SecretString --output text 2>/dev/null | jq -e 'has("temporal-password")' >/dev/null \
  || ! aws --region "${region}" secretsmanager get-secret-value --secret-id "${name}/temporal-database" --query VersionId --output text >/dev/null 2>&1; then
  echo "stop: the database passwords are not all set; run node scripts/dev-secrets.mjs ${outputs} --database-only first" >&2
  exit 1
fi
cp "${outputs}" "${out}/outputs.json"
cp deploy/instance.json "${out}/instance.json"
sudo finch run --rm -v "${out}:/work" "${registry}/harness:${version}" render /work/outputs.json /work/instance.json /work/manifests
# Job の中身は書き換えられないので、何度流しても同じになる検索の属性の Job は、毎回消してから入れ直す。database の Job は
# 終わって十分たつと自分で消える。ほかは server-side apply で入れる。
kubectl --context formica -n temporal delete job formica-temporal-search-attributes --ignore-not-found
kubectl --context formica kustomize "${out}/manifests" | kubectl --context formica apply --server-side --force-conflicts -f -
# Temporal の server は、database の Job が作る Temporal の database と利用者を使う。Job が終わってから入れる。
if kubectl --context formica -n formica-database get job formica-database-roles >/dev/null 2>&1; then
  kubectl --context formica -n formica-database wait --for=condition=complete job/formica-database-roles --timeout=600s
fi
# formica の Pod は Temporal の frontend に名乗るので、Temporal の server も同じ版で入れ、上げる。
"${here}/temporal.sh" "${outputs}" "${version}"
# 検索の属性の Job は Temporal が起きるまで試し直す。登録が済むまで待ち、欠けたまま終わらせない。
kubectl --context formica -n temporal wait --for=condition=complete job/formica-temporal-search-attributes --timeout=900s
echo "deployed formica ${version}"
