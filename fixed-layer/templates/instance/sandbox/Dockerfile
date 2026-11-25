# 製品ごとの sandbox のイメージの例。formica の sandbox のイメージを土台にし、sandboxd と、権限を持たない利用者と、registry の proxy
# だけに出る設定をそのまま受け継ぐ。ここに足すのは、製品を周りの部品ごと端から端まで動かすための道具だけ。
# 作ったイメージを instance の設定の pools に書くと、render.mjs がすべての sandbox の namespace に雛形を足し、rig の pool で選べる。
ARG FORMICA_SANDBOX
FROM ${FORMICA_SANDBOX}
USER root
# 製品が頼る DB を sandbox の中で動かす。データは使い捨てで、本番の DB にはつながない。
RUN apt-get update \
  && apt-get install -y --no-install-recommends postgresql postgresql-client \
  && rm -rf /var/lib/apt/lists/*
# 土台のイメージは、builder と judge が歩き回る Chromium と、その browserd をもう持つ。製品の E2E の試験を Playwright Test で
# 書くなら、その版の test runner をここで入れる。Chromium は土台のものを PLAYWRIGHT_BROWSERS_PATH から使う。
RUN npm install --global --no-fund --no-audit @playwright/test@1.65.1 && npm cache clean --force
USER 10001
