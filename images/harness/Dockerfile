# formica の harness のイメージ。役割の worker、connector、MCP の proxy、mock、ベンチマークと再生の Job が同じイメージで動く。
# 手元では finch build -f images/harness/Dockerfile . でビルドする。
FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY packages ./packages
COPY e2e/package.json ./e2e/package.json
COPY fixed-layer/schema ./fixed-layer/schema
RUN pnpm install --frozen-lockfile --prod

FROM node:24-bookworm-slim
SHELL ["/bin/bash", "-o", "pipefail", "-c"]
ARG TARGETARCH
# 採用条件を評価する OPA。版と checksum を固定して取る。
ARG OPA_VERSION=v1.22.4
ARG OPA_SHA256_amd64=35e3b352e715e80624ead6c89930d8585f6f7d94cdc409eb2a9fe36620dcccba
ARG OPA_SHA256_arm64=9e9afee01319a5044790e59b1a2ece39a943f9b6059b97bd86c7aab88830d833
RUN apt-get update \
  && apt-get install -y --no-install-recommends git ca-certificates curl \
  && curl -fsSLo /usr/local/bin/opa "https://github.com/open-policy-agent/opa/releases/download/${OPA_VERSION}/opa_linux_${TARGETARCH}_static" \
  && if [ "${TARGETARCH}" = "arm64" ]; then sum="${OPA_SHA256_arm64}"; else sum="${OPA_SHA256_amd64}"; fi \
  && echo "${sum}  /usr/local/bin/opa" | sha256sum -c - \
  && chmod 0755 /usr/local/bin/opa \
  && apt-get purge -y curl && apt-get autoremove -y && rm -rf /var/lib/apt/lists/*
COPY --from=build /app /app
# 開発の instance の mock の GitHub が持って起動する製品のリポジトリ。e2e と同じ acme/shop の雛形。
COPY e2e/fixtures/shop /app/mock-repos/shop
# Aurora の証明書を確かめる RDS の CA の束。接続の URL に sslmode=verify-full&sslrootcert=/etc/formica-ca/rds-ca.pem を書く。
# /etc/formica には operator や manifest が設定の ConfigMap をつなぐので、その下に置くと隠れる。
COPY deploy/database/rds-ca.pem /etc/formica-ca/rds-ca.pem
WORKDIR /app
# root では動かさない。書き込めるのは Pod の一時ディレクトリだけにする。
USER 10001:10001
ENV HOME=/tmp NODE_ENV=production
# SIGUSR1 で inspector を開かない。Meta の候補は同じ Pod の同じ利用者で動くので、開けば止める見張りを debugger で止められる。
ENTRYPOINT ["node", "--disable-sigusr1", "/app/packages/harness/src/main.ts"]
CMD ["worker"]
