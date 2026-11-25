#!/usr/bin/env bash
# リポジトリのすべての検査を順に流す。nix develop の中で動かす。どれか一つでも落ちたら止まる。
# 外のサービスには何もつながない。PostgreSQL と nats-server と kube-apiserver は手元で立て、モデルは偽物を使う。
set -euo pipefail
root=$(cd "$(dirname "$0")/.." && pwd)
cd "${root}"

step() { printf '\n== %s\n' "$1"; }

step "eslint"
pnpm exec eslint .

step "tsc"
pnpm exec tsc -p tsconfig.json

step "vitest unit"
pnpm exec vitest run --project unit

step "Pi Durable の storage conformance と PostgreSQL のテスト"
pnpm exec vitest run --project conformance

step "偽物のモデルで Inner Loop と benchmark を通す e2e"
out=$(mktemp -d)
FORMICA_BENCHMARK_RESULT="${out}/result.json" pnpm exec vitest run --project e2e

step "operator の vet と golangci-lint と envtest"
assets=$(mktemp -d)
trap 'rm -rf "${assets}" "${out}"' EXIT
ln -s "$(command -v kube-apiserver)" "${assets}/kube-apiserver"
ln -s "$(command -v etcd)" "${assets}/etcd"
(
  cd operator
  go vet ./...
  golangci-lint run ./...
  KUBEBUILDER_ASSETS="${assets}" go test ./...
)

step "Temporal の server の vet と golangci-lint と試験"
(
  cd temporal-server
  go vet ./...
  golangci-lint run ./...
  go test ./...
)

step "CRD と manifest の kubeconform"
tools/manifests/validate.sh

step "Terraform の fmt と validate と test と tflint"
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

step "固定層の CUE"
cue vet -c fixed-layer/schema/rules.cue fixed-layer/examples/rules.cue
cue export -e rules fixed-layer/schema/rules.cue fixed-layer/examples/rules.cue | diff - fixed-layer/examples/rules.json
for f in fixed-layer/examples/rigs/*.json; do
  cue vet -c -d '#Rig' fixed-layer/schema/rig.cue "${f}"
done

step "採否の Rego"
opa test fixed-layer/examples/adoption

step "Dockerfile の hadolint"
hadolint images/*/Dockerfile fixed-layer/templates/instance/sandbox/Dockerfile

step "Promptfoo の評価を偽物の provider で流す"
npx -y promptfoo@0.126.0 eval -c fixed-layer/examples/promptfoo/promptfooconfig.offline.yaml --no-cache --no-share --no-write

step "e2e の benchmark の結果を Inspect AI の task で score にする"
uv run --no-project --python 3.12 --with inspect-ai inspect eval fixed-layer/examples/inspect/formica_benchmark.py \
  --model mockllm/model -T fixed="${root}/fixed-layer/examples" -T result="${out}/result.json" --log-dir "${out}/logs" --display plain

printf '\nall checks passed\n'
