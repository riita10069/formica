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
# 固定層の rules.json を FORMICA_FIXED_RULES で渡せば、render がその denylist のイメージを書き出さずに止まる。
rules=()
if [ -n "${FORMICA_FIXED_RULES:-}" ]; then
  cp "${FORMICA_FIXED_RULES}" "${out}/rules.json"
  rules=(/work/rules.json)
fi
sudo finch run --rm -v "${out}:/work" "${registry}/harness:${version}" render /work/outputs.json /work/instance.json /work/manifests "${rules[@]}"
# database の Job を formica の本体より先に流す。役割の利用者には schema を作らせず、版が足した利用者 (Temporal の利用者と
# database) もこの Job が作る。何度流しても同じになる Job なので、毎回 namespace ごと作り直し、終わったら管理者の秘密を写した
# formica-database の namespace を消す。
kubectl --context formica delete namespace formica-database --ignore-not-found --wait=true --timeout=300s
kubectl --context formica kustomize "${out}/manifests/database" | kubectl --context formica apply --server-side --force-conflicts -f -
kubectl --context formica -n formica-database wait --for=condition=complete job/formica-database-roles --timeout=600s
kubectl --context formica delete namespace formica-database --wait=false
# Job の中身は書き換えられないので、何度流しても同じになる検索の属性の Job も、毎回消してから入れ直す。ほかは server-side apply
# で入れる。
kubectl --context formica -n temporal delete job formica-temporal-search-attributes --ignore-not-found
kubectl --context formica kustomize "${out}/manifests" | kubectl --context formica apply --server-side --force-conflicts -f -
# apply は manifest から外した Agent を消さない。instance の disabledRoles の役割の Agent は、ここで消す。Agent の名前は役割の名前。
# ACK の Bedrock の controller も agents という名前の resource を持つので、group まで書く。
for role in $(jq -r '.disabledRoles[]? // empty' deploy/instance.json); do
  kubectl --context formica -n formica delete agents.formica.dev "${role}" --ignore-not-found
done
# formica の Pod は Temporal の frontend に名乗るので、Temporal の server も同じ版で入れ、上げる。
"${here}/temporal.sh" "${outputs}" "${version}"
# 検索の属性の Job は Temporal が起きるまで試し直す。登録が済むまで待ち、欠けたまま終わらせない。
kubectl --context formica -n temporal wait --for=condition=complete job/formica-temporal-search-attributes --timeout=900s
echo "deployed formica ${version}"
