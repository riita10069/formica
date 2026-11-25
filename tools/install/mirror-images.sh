#!/usr/bin/env bash
# formica の release のイメージを、この instance の ECR に写す。formica を clone も fork もせず、版の tag のイメージをそのまま使う。
# evaluator は judge と QA を動かす固定層のイメージで、置き場に書けるのは固定層の apply role だけなので、その role で push する。
# 使い方: scripts/mirror-images.sh <terraform output -json の結果> <formica の release のイメージの置き場> <版>。Finch は Linux では root で動く。
set -euo pipefail
outputs=$1
source_registry=$2
version=$3
region=$(jq -r .region.value "${outputs}")
registry=$(jq -r .images.value.harness "${outputs}" | cut -d/ -f1)
login() { aws ecr get-login-password --region "${region}" | sudo finch login --username AWS --password-stdin "${registry}" >/dev/null; }
login
for name in harness sandbox operator temporal-server; do
  image=$(jq -r ".images.value[\"${name}\"]" "${outputs}")
  sudo finch pull -q "${source_registry}/${name}:${version}"
  sudo finch tag "${source_registry}/${name}:${version}" "${image}:${version}"
  sudo finch push -q "${image}:${version}"
done
role=$(jq -r .fixed_layer_apply_role.value "${outputs}")
creds=$(aws sts assume-role --role-arn "${role}" --role-session-name formica-mirror-evaluator --query Credentials --output json)
AWS_ACCESS_KEY_ID=$(jq -r .AccessKeyId <<<"${creds}") AWS_SECRET_ACCESS_KEY=$(jq -r .SecretAccessKey <<<"${creds}") AWS_SESSION_TOKEN=$(jq -r .SessionToken <<<"${creds}") \
  bash -c "aws ecr get-login-password --region ${region} | sudo finch login --username AWS --password-stdin ${registry} >/dev/null"
evaluator=$(jq -r .images.value.evaluator "${outputs}")
sudo finch tag "${source_registry}/harness:${version}" "${evaluator}:${version}"
sudo finch push -q "${evaluator}:${version}"
login
echo "mirrored ${version}"
