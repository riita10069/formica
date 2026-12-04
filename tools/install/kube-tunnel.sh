#!/usr/bin/env bash
# EKS の private の API に、Session Manager の踏み台を通して手元の 127.0.0.1:8443 からつなぐ。受け付けの口は作らない。
# 使い方: tools/install/kube-tunnel.sh <terraform output -json の結果>。止めるまで前で動くので、ghost で動かす。
set -euo pipefail
outputs=$1
region=$(jq -r .region.value "${outputs}")
cluster=$(jq -r .cluster_name.value "${outputs}")
bastion=$(jq -r .bastion_instance_id.value "${outputs}")
[ "${bastion}" != "null" ] || { echo "enable_operator_bastion is false" >&2; exit 1; }
host=$(aws eks describe-cluster --region "${region}" --name "${cluster}" --query cluster.endpoint --output text | sed 's#https://##')
# kubeconfig は 127.0.0.1:8443 を向け、証明書の名前は本物の endpoint で確かめる。
aws eks update-kubeconfig --region "${region}" --name "${cluster}" --alias formica >/dev/null
kubectl config set-cluster "$(kubectl config view -o jsonpath="{.contexts[?(@.name=='formica')].context.cluster}")" --server=https://127.0.0.1:8443 --tls-server-name="${host}" >/dev/null
# Session Manager は使われない session を idle timeout で切る。切れたら張り直し、deploy の途中で cluster に届かなくならないようにする。
# 止めるときは ghost stop で、この loop ごと止める。
while true; do
  aws ssm start-session --region "${region}" --target "${bastion}" --document-name AWS-StartPortForwardingSessionToRemoteHost \
    --parameters "host=${host},portNumber=443,localPortNumber=8443" || true
  echo "the tunnel closed; opening it again" >&2
  sleep 2
done
