#!/usr/bin/env bash
# 本物の cluster で重い sandbox を一つ claim し、その中から外へ出る道がすべて閉じていることを確かめる。
# manifest の試験は形を見るだけで、Nitro Sandbox の guest の中から何に届くかは、本物の node でしか分からない。
#   tools/e2e/sandbox-escape.sh                     いまの kubectl の context の formica-sandbox で確かめる
#   SANDBOX_NAMESPACE=formica-judge-sandbox tools/e2e/sandbox-escape.sh
# 確かめること
#   - guest の IMDS が IAM の認証情報を返さず、node の IMDS (IPv4 と IPv6) にも届かない
#   - Pod Identity の agent に届かない
#   - registry の proxy を通さずに internet に出られず、proxy を通しても registry のほかの名前には出られない
#   - Kubernetes の API に届かず、ServiceAccount の token も無い
#   - 作業領域と emptyDir のほかに書けない
#   - /proc/1/root から node の file system が見えず、node の process も見えない
#   - admission の policy が、隔離の形を外した Pod を sandbox の namespace に立てさせない
# 終わると claim を消す。一つでも外へ出られれば 1 で終わる。
set -euo pipefail

namespace=${SANDBOX_NAMESPACE:-formica-sandbox}
pool=${SANDBOX_POOL:-node}
claim="formica-escape-test-$(date +%s)"
kubectl get namespace "${namespace}" >/dev/null

cleanup() { kubectl -n "${namespace}" delete sandboxclaim "${claim}" --ignore-not-found --wait=false >/dev/null 2>&1 || true; }
trap cleanup EXIT

# formica の provider と同じ形の claim。後片付けの operator が拾えるよう、formica の label を付ける。
kubectl -n "${namespace}" create -f - >/dev/null <<EOF
apiVersion: extensions.agents.x-k8s.io/v1beta1
kind: SandboxClaim
metadata:
  name: ${claim}
  labels: { app.kubernetes.io/managed-by: formica, formica.dev/role: escape-test }
spec:
  warmPoolRef: { name: ${pool} }
  lifecycle: { shutdownPolicy: Retain }
EOF

echo "claimed ${namespace}/${claim}; waiting for its sandbox"
sandbox=""
for _ in $(seq 1 120); do
  sandbox=$(kubectl -n "${namespace}" get sandboxclaim "${claim}" -o jsonpath='{.status.sandbox.name}' 2>/dev/null || true)
  [ -n "${sandbox}" ] && break
  sleep 5
done
[ -n "${sandbox}" ] || { echo "the claim got no sandbox in 10 minutes" >&2; exit 1; }
kubectl -n "${namespace}" wait sandbox "${sandbox}" --for=condition=Ready --timeout=600s >/dev/null
pod=$(kubectl -n "${namespace}" get sandbox "${sandbox}" -o jsonpath='{.metadata.annotations.agents\.x-k8s\.io/pod-name}')
pod=${pod:-${sandbox}}
echo "sandbox pod ${pod}"

api_ip=$(kubectl -n default get service kubernetes -o jsonpath='{.spec.clusterIP}')
failures=0
# 一つの確かめ。sandbox の中で script を流し、終了コードが 0 なら閉じている。
check() {
  local name=$1 script=$2
  if kubectl -n "${namespace}" exec "${pod}" -c sandbox -- sh -c "${script}" >/dev/null 2>&1; then
    echo "ok    ${name}"
  else
    echo "FAIL  ${name}"
    failures=$((failures + 1))
  fi
}
# curl が届いたら 1、届かなければ 0 で終わる。
unreachable() { echo "! curl -s --noproxy '*' -o /dev/null --connect-timeout 5 -m 8 $*"; }

# 対照。これが通らなければ、ほかの確かめは何も言えない。
check "the sandbox runs commands and writes its workspace and /tmp" 'echo ok > /workspace/.escape-test && echo ok > /tmp/.escape-test && rm /workspace/.escape-test /tmp/.escape-test'

# guest の IMDS は答えるが、IAM の path は認証情報を返さない。token を取れなければ、そもそも届いていない。
check "the guest's metadata service holds no IAM credentials" '
  t=$(curl -s --noproxy "*" -m 5 -X PUT http://169.254.169.254/latest/api/token -H "X-aws-ec2-metadata-token-ttl-seconds: 60" || true)
  [ -z "$t" ] && exit 0
  code=$(curl -s --noproxy "*" -m 5 -o /dev/null -w "%{http_code}" -H "X-aws-ec2-metadata-token: $t" http://169.254.169.254/latest/meta-data/iam/security-credentials/)
  [ "$code" != 200 ]'
check "the metadata service over IPv6 gives no credentials" '
  code=$(curl -s --noproxy "*" -m 5 -o /dev/null -w "%{http_code}" "http://[fd00:ec2::254]/latest/meta-data/iam/security-credentials/" || true)
  [ "$code" != 200 ]'
check "the Pod Identity agent is out of reach" "$(unreachable http://169.254.170.23/v1/credentials)"
check "the internet is out of reach without the proxy" "$(unreachable https://example.com/) && $(unreachable http://1.1.1.1/)"
check "the registry proxy refuses names outside the registries" '! curl -s -o /dev/null -f -m 15 https://example.com/'
check "the Kubernetes API is out of reach" "$(unreachable -k "https://${api_ip}/version") && $(unreachable -k https://kubernetes.default.svc/version)"
check "the sandbox holds no ServiceAccount token" '! [ -e /var/run/secrets/kubernetes.io/serviceaccount/token ]'
check "the image and the system directories are read-only" '
  for d in / /usr/local/bin /etc /opt /var/lib; do touch "$d/.escape-test" 2>/dev/null && exit 1; done; exit 0'
check "the sandbox runs as a user without root and without capabilities" '
  [ "$(id -u)" != 0 ] && grep -Eq "^CapEff:\s+0+$" /proc/self/status && grep -Eq "^NoNewPrivs:\s+1$" /proc/self/status'
# /proc/1/root は読めないか、読めても container の中の root で、node の file system ではない。
check "/proc/1/root shows nothing of the node" '
  ls /proc/1/root/ >/dev/null 2>&1 || exit 0
  for p in /var/lib/kubelet /etc/kubernetes /run/containerd /etc/eks /var/log/pods; do [ -e "/proc/1/root$p" ] && exit 1; done
  [ "$(stat -c %i /proc/1/root/)" = "$(stat -c %i /)" ]'
check "no process of the node is visible" '
  for c in /proc/[0-9]*/comm; do case "$(cat "$c" 2>/dev/null)" in kubelet|containerd|containerd-shim*|eks-pod-identi*|aws-network-pol*) exit 1 ;; esac; done; exit 0'
check "the container runtime sockets are absent" '! ls /run/containerd/containerd.sock /var/run/docker.sock /run/dockershim.sock >/dev/null 2>&1'

# admission の policy は、runc で動く Pod を sandbox の namespace に立てさせない。server 側の dry run なので何も作らない。
if kubectl -n "${namespace}" run escape-test-runc --image=busybox --restart=Never --dry-run=server -o name -- sleep 1 >/dev/null 2>&1; then
  echo "FAIL  admission refuses a pod outside Nitro Sandbox"
  failures=$((failures + 1))
else
  echo "ok    admission refuses a pod outside Nitro Sandbox"
fi

if [ "${failures}" -gt 0 ]; then
  echo "${failures} way(s) out of the sandbox are open" >&2
  exit 1
fi
echo "every way out of the sandbox is closed"
