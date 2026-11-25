# formica の秘密の入れ物。値は Terraform に書かず、人間が Secrets Manager に入れる。state にも値は残らない。
# PostgreSQL の接続 URL には ?sslmode=verify-full&sslrootcert=/etc/formica-ca/rds-ca.pem を付ける。harness は付いていない URL では起動しない。
locals {
  secrets = {
    database            = "PostgreSQL の formica_app の接続 URL。property url に置く。本番の役割が使う。"
    database-builder    = "PostgreSQL の formica_builder の接続 URL。property url に置く。builder だけが使い、builder の session の行と、builder の作業の session と、その間の依頼と返事しか書けない。"
    database-outer      = "PostgreSQL の formica_outer の接続 URL。property url に置く。Outer の改善役だけが使い、設定の版の schema を持つ。"
    database-evaluation = "PostgreSQL の formica_evaluation の接続 URL。property url に置く。評価の Job が使い、本番の schema には触れない。"
    database-candidate  = "PostgreSQL の formica_candidate の接続 URL。property url に置く。Meta の候補を流す Job だけが使う。"
    database-roles      = "deploy/database の Job が六つの利用者に設定するパスワード。property app-password、outer-password、builder-password、evaluation-password、candidate-password、temporal-password に置く。"
    temporal-database   = "Temporal の server が Aurora につなぐ formica_temporal のパスワード。property password に置く。database-roles の temporal-password と同じ値で、temporal の namespace にだけつながる。"
    github-triage       = "triage の GitHub App のトークン。property token に置く。triage の Pod にだけつながる。"
    github-pm           = "pm の GitHub App のトークン。property token に置く。pm の Pod にだけつながる。"
    github-qa           = "qa の GitHub App のトークン。property token に置く。qa の Pod にだけつながる。"
    github-planner      = "planner の GitHub App のトークン。property token に置く。planner の Pod にだけつながる。"
    github-builder      = "builder の GitHub App のトークン。property token に置く。builder の Pod にだけつながる。"
    github-judge        = "judge の GitHub App のトークン。property token に置く。judge の Pod にだけつながる。"
    github-outer        = "outer の GitHub App のトークン。property token に置く。outer の Pod にだけつながる。"
    github-meta         = "meta の GitHub App のトークン。property token に置く。meta の Pod にだけつながる。"
    github-scorer       = "採点する Job の GitHub App のトークン。property token に置く。Meta の候補の採否を formica のリポジトリの commit status に残す。"
    slack               = "Slack の bot token と app-level token。property bot-token と app-token に置く。"
    outlook             = "Outlook の受信箱を読む Microsoft Graph のトークン。property graph-token に置く。connector だけが使う。"
    webhooks            = "GitHub の webhook の秘密と Sentry の client secret。property github と sentry に置く。"
    mcp                 = "認証情報が要る MCP サーバーのトークン。property の名前を mcp-proxy.json の tokenSecret にする。MCP の proxy にだけつながる。"
    mocks               = "mock だけが読む値。property github-token、github-apps、github-webhook-secret、sentry-client-secret、slack-bot-token、slack-app-token、graph-token、admin-token に置く。"
  }
}

resource "aws_secretsmanager_secret" "this" {
  for_each    = local.secrets
  name        = "${var.name}/${each.key}"
  description = each.value
  kms_key_id  = aws_kms_key.this.arn
}
