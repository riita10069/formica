#!/usr/bin/env bash
# harness、sandbox、operator のイメージを Finch で作り、ECR に push する。tag は commit の SHA にし、latest は使わない。
# evaluator は judge と QA を動かす固定層のイメージで、置き場に書けるのは固定層の apply role だけなので、その role で push する。
# 使い方: tools/install/push-images.sh <terraform output -json の結果>。Finch は Linux では root で動く。
set -euo pipefail
cd "$(dirname "$0")/../.."
outputs=$1
tag=$(git rev-parse HEAD)
[ -z "$(git status --porcelain --untracked-files=no)" ] || { echo "commit first; the tag names the commit" >&2; exit 1; }
region=$(jq -r .region.value "${outputs}")
registry=$(jq -r .images.value.harness "${outputs}" | cut -d/ -f1)
login() { aws ecr get-login-password --region "${region}" | sudo finch login --username AWS --password-stdin "${registry}" >/dev/null; }
login
for name in harness sandbox operator temporal-server; do
  image=$(jq -r ".images.value[\"${name}\"]" "${outputs}")
  # GOPROXY を決めた手元では、Go の module もその取り方で取る。
  sudo finch build -q ${GOPROXY:+--build-arg GOPROXY="${GOPROXY}"} -t "${image}:${tag}" -f "images/${name}/Dockerfile" .
  sudo finch push -q "${image}:${tag}"
done
# evaluator は harness と同じ commit から作る。push だけを apply role で行う。
role=$(jq -r .fixed_layer_apply_role.value "${outputs}")
creds=$(aws sts assume-role --role-arn "${role}" --role-session-name formica-push-evaluator --query Credentials --output json)
AWS_ACCESS_KEY_ID=$(jq -r .AccessKeyId <<<"${creds}") AWS_SECRET_ACCESS_KEY=$(jq -r .SecretAccessKey <<<"${creds}") AWS_SESSION_TOKEN=$(jq -r .SessionToken <<<"${creds}") \
  bash -c "aws ecr get-login-password --region ${region} | sudo finch login --username AWS --password-stdin ${registry} >/dev/null"
evaluator=$(jq -r .images.value.evaluator "${outputs}")
sudo finch tag "$(jq -r .images.value.harness "${outputs}"):${tag}" "${evaluator}:${tag}"
sudo finch push -q "${evaluator}:${tag}"
login
echo "pushed ${tag}"
