#!/usr/bin/env bash
# リポジトリのすべての検査を順に流す。nix develop の中で動かす。どれか一つでも落ちたら止まる。
# 外のサービスには何もつながない。PostgreSQL と nats-server と kube-apiserver は手元で立て、モデルは偽物を使う。
#   tools/check.sh                  すべての段を流す
#   tools/check.sh operator unit    名前を挙げた段だけを流す。CI で落ちた段だけを手元で流し直すときに使う
#   tools/check.sh --list           段の名前を並べる
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "${root}"

# 段の多くは node の道具を使う。CI の job は段を分けて流すので、どの段からでも依存がそろうよう先に入れる。lockfile は変えない。
# Go の段だけを流す CI の job の shell には node が無いので、そのときは入れない。
if command -v pnpm >/dev/null; then pnpm install --frozen-lockfile --prefer-offline --reporter=silent; fi

out=$(mktemp -d)
assets=$(mktemp -d)
trap 'rm -rf "${assets}" "${out}"' EXIT

# eslint
check_lint() {
  pnpm exec eslint .
}

# tsc
check_tsc() {
  pnpm exec tsc -p tsconfig.json
}

# vitest unit
check_unit() {
  # FORMICA_SHARD に 1/2 のように書けば、単体の試験をその分だけ流す。CI は単体の試験を二つの job に分ける。
  pnpm exec vitest run --project unit ${FORMICA_SHARD:+--shard=${FORMICA_SHARD}}
}

# Pi Durable の storage conformance と PostgreSQL のテスト
check_conformance() {
  pnpm exec vitest run --project conformance
}

# 偽物のモデルで Inner Loop と benchmark を通す e2e
check_e2e() {
  FORMICA_BENCHMARK_RESULT="${out}/result.json" pnpm exec vitest run --project e2e
}

# operator の vet と golangci-lint と envtest
check_operator() {
  ln -s "$(command -v kube-apiserver)" "${assets}/kube-apiserver"
  ln -s "$(command -v etcd)" "${assets}/etcd"
  (
    cd operator
    go vet ./...
    golangci-lint run ./...
    KUBEBUILDER_ASSETS="${assets}" go test ./...
  )
}

# Temporal の server の vet と golangci-lint と試験
check_temporal() {
  (
    cd temporal-server
    go vet ./...
    golangci-lint run ./...
    go test ./...
  )
}

# CRD と manifest の kubeconform
check_manifests() {
  tools/manifests/validate.sh
}

# Terraform の fmt と validate と test と tflint
check_terraform() {
  (
    cd terraform
    terraform fmt -check -recursive
    terraform init -backend=false -input=false >/dev/null
    terraform validate
    (cd bootstrap && terraform init -backend=false -input=false >/dev/null && terraform validate)
    # provider を偽物に差し替えて、固定層と holdout の境界と、公開の口が既定で無いことを確かめる。AWS は呼ばない。
    terraform test
    # tflint は ruleset を GitHub の release から取る。認証なしでは rate limit に当たるので gh のトークンを環境変数で渡す。
    GITHUB_TOKEN=${GITHUB_TOKEN:-$(gh auth token 2>/dev/null || true)} tflint --init >/dev/null
    tflint
  )
}

# 固定層の CUE
check_cue() {
  cue vet -c fixed-layer/schema/rules.cue fixed-layer/examples/rules.cue
  cue export -e rules fixed-layer/schema/rules.cue fixed-layer/examples/rules.cue | diff - fixed-layer/examples/rules.json
  for f in fixed-layer/examples/rigs/*.json; do
    cue vet -c -d '#Rig' fixed-layer/schema/rig.cue "${f}"
  done
}

# 採否の Rego
check_rego() {
  opa test fixed-layer/examples/adoption
  opa test fixed-layer/examples/lint
  opa check --strict fixed-layer/examples/lint
}

# Dockerfile の hadolint
check_hadolint() {
  hadolint images/*/Dockerfile fixed-layer/templates/ops/sandbox/Dockerfile
}

# Promptfoo の評価を偽物の provider で流す
check_promptfoo() {
  npx -y promptfoo@0.126.0 eval -c fixed-layer/examples/promptfoo/promptfooconfig.offline.yaml --no-cache --no-share --no-write
}

# e2e の benchmark の結果を Inspect AI の task で score にする
check_inspect() {
  # benchmark の結果は e2e の段が書く。e2e を流していなければ先に流す。
  [ -f "${out}/result.json" ] || check_e2e
  uv run --no-project --python 3.12 --with inspect-ai inspect eval fixed-layer/examples/inspect/formica_benchmark.py \
    --model mockllm/model -T fixed="${root}/fixed-layer/examples" -T result="${out}/result.json" --log-dir "${out}/logs" --display plain
}

steps=(lint tsc unit conformance e2e operator temporal manifests terraform cue rego hadolint promptfoo inspect)
labels=("eslint" "tsc" "vitest unit" "Pi Durable の storage conformance と PostgreSQL のテスト" "偽物のモデルで Inner Loop と benchmark を通す e2e" "operator の vet と golangci-lint と envtest" "Temporal の server の vet と golangci-lint と試験" "CRD と manifest の kubeconform" "Terraform の fmt と validate と test と tflint" "固定層の CUE" "採否の Rego" "Dockerfile の hadolint" "Promptfoo の評価を偽物の provider で流す" "e2e の benchmark の結果を Inspect AI の task で score にする")
if [ "${1:-}" = "--list" ]; then
  for i in "${!steps[@]}"; do printf '%-12s %s\n' "${steps[$i]}" "${labels[$i]}"; done
  exit 0
fi
selected=("$@")
[ ${#selected[@]} -gt 0 ] || selected=("${steps[@]}")
for name in "${selected[@]}"; do
  found=
  for i in "${!steps[@]}"; do
    [ "${steps[$i]}" = "${name}" ] && found=${i}
  done
  [ -n "${found}" ] || { echo "unknown step ${name}; see tools/check.sh --list" >&2; exit 2; }
  printf '\n== %s\n' "${labels[$found]}"
  "check_${name}"
done
[ $# -gt 0 ] && printf '\nthe named checks passed\n' || printf '\nall checks passed\n'
