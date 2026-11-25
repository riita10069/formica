#!/usr/bin/env bash
# formica の manifest より先に、formica が使う三つの controller を、deploy/crds/third-party/VERSIONS の版で cluster に入れる。
# 使い方: tools/install/cluster.sh。kubectl の context は formica (tools/install/kube-tunnel.sh が作る) を使う。
set -euo pipefail
cd "$(dirname "$0")/../.."
version() { awk -v n="$1" '$1 == n { print $2 }' deploy/crds/third-party/VERSIONS; }
ctx=(--kube-context formica)
k=(kubectl --context formica)

# External Secrets Operator。ServiceAccount の名前は、Terraform の Pod Identity の関連付けと同じ external-secrets にする。
eso=$(version external-secrets); eso=${eso#helm-chart-}
helm repo add external-secrets https://charts.external-secrets.io >/dev/null
helm upgrade --install external-secrets external-secrets/external-secrets "${ctx[@]}" --version "${eso}" \
  --namespace external-secrets --create-namespace --set serviceAccount.name=external-secrets --set installCRDs=true --wait

# KEDA。開くべき session を数えるため Aurora につなぎ、その CA の束を formica の kustomization が作る ConfigMap から載せる。
keda=$(version keda); keda=${keda#v}
helm repo add kedacore https://kedacore.github.io/charts >/dev/null
helm upgrade --install keda kedacore/keda "${ctx[@]}" --version "${keda}" --namespace keda --create-namespace \
  -f tools/install/keda-values.yaml

# Agent Sandbox の controller と extensions。
asb=$(version agent-sandbox)
"${k[@]}" apply --server-side -f "https://github.com/kubernetes-sigs/agent-sandbox/releases/download/${asb}/sandbox-with-extensions.yaml"
"${k[@]}" -n agent-sandbox-system rollout status deploy --timeout=300s
