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
# Web アプリを利用者と同じブラウザで端から端まで動かす。版は固定する。
ENV PLAYWRIGHT_BROWSERS_PATH=/opt/playwright
RUN npx -y playwright@1.56.1 install --with-deps chromium && chmod -R a+rX /opt/playwright
USER 10001
