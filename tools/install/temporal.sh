#!/usr/bin/env bash
# Temporal の server を、formica の ClaimMapper を足したイメージで cluster に入れる。deploy.sh が formica の manifest を入れたあとに呼ぶ。
# temporal の namespace、ServiceAccount、database のパスワードの Secret、RDS の CA の ConfigMap は formica の manifest が作る。
# 使い方: tools/install/temporal.sh <terraform output -json の結果> <formica の版>
set -euo pipefail
cd "$(dirname "$0")/../.."
outputs=$1
version=$2
chart=$(awk '$1 == "temporal-chart" { print $2 }' deploy/crds/third-party/VERSIONS)
values=$(mktemp)
trap 'rm -f "${values}"' EXIT
TEMPORAL_IMAGE=$(jq -r '.images.value["temporal-server"]' "${outputs}") \
DATABASE_ENDPOINT=$(jq -r .database_endpoint.value "${outputs}") \
VERSION=${version} \
  envsubst '${TEMPORAL_IMAGE} ${DATABASE_ENDPOINT} ${VERSION}' < tools/install/temporal-values.yaml > "${values}"
helm repo add temporal https://go.temporal.io/helm-charts >/dev/null
helm upgrade --install temporal temporal/temporal --kube-context formica --version "${chart}" --namespace temporal -f "${values}" --wait --timeout 15m
