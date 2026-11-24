# formica の秘密の入れ物。値は Terraform に書かず、人間が Secrets Manager に入れる。state にも値は残らない。
locals {
  secrets = {
    database = "PostgreSQL の接続 URL。property url に置く。"
    github   = "formica の GitHub App のトークン。property token に置く。publisher にだけつながる。"
    slack    = "Slack の bot token と app-level token。property bot-token と app-token に置く。"
    webhooks = "GitHub の webhook の秘密と Sentry の client secret。property github と sentry に置く。"
    mocks    = "mock のための Graph のトークンと差し込みの口のトークン。property graph-token と admin-token に置く。"
  }
}

resource "aws_secretsmanager_secret" "this" {
  for_each    = local.secrets
  name        = "${var.name}/${each.key}"
  description = each.value
  kms_key_id  = aws_kms_key.this.arn
}
