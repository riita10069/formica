#!/usr/bin/env bash
# harness、sandbox、operator のイメージを Finch で作り、ECR に push する。tag は commit の SHA にし、latest は使わない。
# evaluator は judge と QA を動かす固定層のイメージで、置き場に書けるのは固定層の apply role だけなので、その role で push する。
# 使い方: tools/install/push-images.sh <terraform output -json の結果>。Finch は Linux では root で動く。
# 終わりに、instance の設定の tags に書く値を、tag@sha256:<digest> の形の JSON で標準出力に出す。tag は付け替えられるので、
# render.mjs は digest で引く。jq -s '.[0] * .[1]' deploy/instance.json <(tools/install/push-images.sh outputs.json) で合わせる。
set -euo pipefail
cd "$(dirname "$0")/../.."
outputs=$1
tag=$(git rev-parse HEAD)
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "commit first; the tag names the commit" >&2; exit 1; }
region=$(jq -r .region.value "${outputs}")
registry=$(jq -r .images.value.harness "${outputs}" | cut -d/ -f1)
login() { aws ecr get-login-password --region "${region}" | sudo finch login --username AWS --password-stdin "${registry}" >/dev/null; }
login
# push したイメージの digest を ECR に聞く。手元の finch の記録ではなく、置き場が実際に持つ中身の digest を使う。
digest() {
  local repository=${1#*/}
  aws ecr describe-images --region "${region}" --repository-name "${repository}" --image-ids imageTag="${tag}" --query 'imageDetails[0].imageDigest' --output text
}
declare -A digests
for name in harness sandbox operator temporal-server; do
  image=$(jq -r ".images.value[\"${name}\"]" "${outputs}")
  # GOPROXY を決めた手元では、Go の module もその取り方で取る。
  sudo finch build -q ${GOPROXY:+--build-arg GOPROXY="${GOPROXY}"} -t "${image}:${tag}" -f "images/${name}/Dockerfile" . >&2
  sudo finch push -q "${image}:${tag}" >&2
  digests[${name}]=$(digest "${image}")
done
# evaluator は harness と同じ commit から作る。push だけを apply role で行う。
role=$(jq -r .fixed_layer_apply_role.value "${outputs}")
creds=$(aws sts assume-role --role-arn "${role}" --role-session-name formica-push-evaluator --query Credentials --output json)
AWS_ACCESS_KEY_ID=$(jq -r .AccessKeyId <<<"${creds}") AWS_SECRET_ACCESS_KEY=$(jq -r .SecretAccessKey <<<"${creds}") AWS_SESSION_TOKEN=$(jq -r .SessionToken <<<"${creds}") \
  bash -c "aws ecr get-login-password --region ${region} | sudo finch login --username AWS --password-stdin ${registry} >/dev/null"
evaluator=$(jq -r .images.value.evaluator "${outputs}")
sudo finch tag "$(jq -r .images.value.harness "${outputs}"):${tag}" "${evaluator}:${tag}"
sudo finch push -q "${evaluator}:${tag}" >&2
# evaluator は harness と同じイメージに別の名を付けて push したものなので、中身の digest も同じ。固定層の置き場を読む権限に頼らない。
digests[evaluator]=${digests[harness]}
login
for name in "${!digests[@]}"; do
  case ${digests[${name}]} in sha256:*) ;; *) echo "no digest for ${name}: ${digests[${name}]}" >&2; exit 1 ;; esac
done
echo "pushed ${tag}" >&2
jq -n --arg tag "${tag}" --arg harness "${digests[harness]}" --arg sandbox "${digests[sandbox]}" --arg operator "${digests[operator]}" --arg evaluator "${digests[evaluator]}" \
  '{tags: {harness: "\($tag)@\($harness)", sandbox: "\($tag)@\($sandbox)", operator: "\($tag)@\($operator)", evaluator: "\($tag)@\($evaluator)"}}'
