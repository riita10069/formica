# formica の harness のイメージ。役割の worker、connector、MCP の proxy、mock、ベンチマークと再生の Job が同じイメージで動く。
# 手元では finch build -f images/harness/Dockerfile . でビルドする。
FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY e2e/package.json ./e2e/package.json
COPY fixed-layer/schema ./fixed-layer/schema
RUN pnpm install --frozen-lockfile --prod

FROM node:24-bookworm-slim@sha256:f3690d9da7fcdea20facb2f14f08cbd0f6e442164d8b4bae44f11e850597b48f
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ARG TARGETARCH
# 採用条件を評価する OPA。版と checksum を固定して取る。
ARG OPA_VERSION=v1.22.4
ARG OPA_SHA256_amd64=35e3b352e715e80624ead6c89930d8585f6f7d94cdc409eb2a9fe36620dcccba
ARG OPA_SHA256_arm64=9e9afee01319a5044790e59b1a2ece39a943f9b6059b97bd86c7aab88830d833
# 固定層を持つ製品のリポジトリの CI が、固定層の rules.cue と rig を確かめる CUE。版と checksum を固定して取る。
ARG CUE_VERSION=v0.17.1
ARG CUE_SHA256_amd64=a39b0c97695069d95d276d99be0f5dbabb081d801bfdc9ba49b76efaf94e2369
ARG CUE_SHA256_arm64=0d729be30d52c952ca38fc9dcb692caa09d8463fa0b64df5781312779183fbcd
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl \
  && curl -fsSLo /usr/local/bin/opa "https://github.com/open-policy-agent/opa/releases/download/${OPA_VERSION}/opa_linux_${TARGETARCH}_static" \
  && if [ "${TARGETARCH}" = "arm64" ]; then sum="${OPA_SHA256_arm64}"; else sum="${OPA_SHA256_amd64}"; fi \
  && echo "${sum}  /usr/local/bin/opa" | sha256sum -c - \
  && chmod 0755 /usr/local/bin/opa \
  && curl -fsSLo /tmp/cue.tar.gz "https://github.com/cue-lang/cue/releases/download/${CUE_VERSION}/cue_${CUE_VERSION}_linux_${TARGETARCH}.tar.gz" \
  && if [ "${TARGETARCH}" = "arm64" ]; then sum="${CUE_SHA256_arm64}"; else sum="${CUE_SHA256_amd64}"; fi \
  && echo "${sum}  /tmp/cue.tar.gz" | sha256sum -c - \
  && tar -xzf /tmp/cue.tar.gz -C /usr/local/bin cue \
  && rm -f /tmp/cue.tar.gz \
  && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
COPY --from=build /app /app
# formica を別の Project に当てるときに配るもの。formica は clone も fork もせず、このイメージの init で instance のディレクトリと製品のリポジトリの雛形を
# 作り、render で manifest を書き出し、validate-fixed-layer で固定層を確かめる。
COPY deploy /app/deploy
COPY tools/manifests/render.mjs /app/tools/manifests/render.mjs
COPY tools/install /app/tools/install
COPY fixed-layer /app/fixed-layer
COPY terraform/outputs.tf terraform/dev.tfvars.example /app/terraform/
COPY docs/tenets.md /app/docs/tenets.md
# Agent の YAML で名前だけを書く skill。harness は /app/skills/<名前>/SKILL.md を読む。
COPY skills /app/skills
# 開発の instance の mock の GitHub が持って起動する製品のリポジトリ。e2e と同じ acme/shop の雛形。
COPY e2e/fixtures/shop /app/mock-repos/shop
# Aurora の証明書を確かめる RDS の CA の束。接続の URL に sslmode=verify-full&sslrootcert=/etc/formica-ca/rds-ca.pem を書く。
# /etc/formica には operator や manifest が設定の ConfigMap をつなぐので、その下に置くと隠れる。
COPY deploy/database/rds-ca.pem /etc/formica-ca/rds-ca.pem
WORKDIR /app
# session の workflow は build のうちに束ねておく。Pod の中で束ねると、webpack と swc が書き込める実行の場所を求め、root の
# ファイルシステムを読み取り専用にした Pod では動かない。束ねたものは worker がそのまま読む。
RUN node /app/packages/orchestration/src/bundle.ts /app/workflow-bundle.js
ENV FORMICA_WORKFLOW_BUNDLE=/app/workflow-bundle.js
# root では動かさない。書き込めるのは Pod の一時ディレクトリだけにする。
USER 10001:10001
# イメージの版。init が書き出す instance のディレクトリと固定層は、この版の module とイメージを読む。
ARG FORMICA_VERSION=main
ENV HOME=/tmp NODE_ENV=production FORMICA_VERSION=${FORMICA_VERSION}
# SIGUSR1 で inspector を開かない。Meta の候補は同じ Pod の同じ利用者で動くので、開けば止める見張りを debugger で止められる。
ENTRYPOINT ["node", "--disable-sigusr1", "/app/packages/harness/src/main.ts"]
CMD ["worker"]
