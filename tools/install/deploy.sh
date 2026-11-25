#!/usr/bin/env bash
# formica の manifest を、.formica-version に書いた版のイメージで書き出し、cluster に入れる。formica のリポジトリは手元に持たない。
# EKS の API は private なので、scripts/kube-tunnel.sh で踏み台を通した kubectl の context (formica) から流す。
# 使い方: scripts/deploy.sh <terraform output -json の結果>
set -euo pipefail
cd "$(dirname "$0")/.."
outputs=$1
version=$(sed -n 1p .formica-version)
registry=$(sed -n 2p .formica-version)
out=$(mktemp -d)
trap 'rm -rf "${out}"' EXIT
cp "${outputs}" "${out}/outputs.json"
cp deploy/instance.json "${out}/instance.json"
sudo finch run --rm -v "${out}:/work" "${registry}/harness:${version}" render /work/outputs.json /work/instance.json /work/manifests
# 作り直せない Job は、変わったときだけ消して作り直す。ほかは server-side apply で入れる。
kubectl --context formica kustomize "${out}/manifests" | kubectl --context formica apply --server-side --force-conflicts -f -
echo "deployed formica ${version}"
