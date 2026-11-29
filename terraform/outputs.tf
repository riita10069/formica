output "name" {
  description = "instance の名前。Secrets Manager の秘密の名前の先頭に付き、ExternalSecret の key になる。"
  value       = var.name
}

output "cluster_name" {
  description = "EKS の cluster の名前。"
  value       = aws_eks_cluster.this.name
}

output "buckets" {
  description = "objects、fixed、holdout の bucket の名前。"
  value       = { for k, v in aws_s3_bucket.this : k => v.bucket }
}

output "event_bus" {
  description = "formica のバスと、inbox と再生の queue。"
  value = {
    bus          = aws_cloudwatch_event_bus.formica.name
    archive      = aws_cloudwatch_event_archive.formica.arn
    inbox_queue  = aws_sqs_queue.inbox.url
    bus_arn      = aws_cloudwatch_event_bus.formica.arn
    replay_rule  = aws_cloudwatch_event_rule.replay.arn
    scorer_rule  = aws_cloudwatch_event_rule.replay_scorer.arn
    scorer_queue = aws_sqs_queue.replay_scorer.url
    replay_queue = aws_sqs_queue.replay.url
    alarm_queue  = aws_sqs_queue.alarms.url
  }
}

output "database_endpoint" {
  description = "Aurora の writer の endpoint。VPC の中からだけ届く。"
  value       = aws_rds_cluster.this.endpoint
}

output "fixed_layer_apply_role" {
  description = "固定層に書き込める唯一の role。"
  value       = aws_iam_role.fixed_layer_apply.arn
}

output "public_webhook_url" {
  description = "enable_public_webhooks が true のときだけの、公開の webhook の URL。"
  value       = var.enable_public_webhooks ? aws_apigatewayv2_api.webhook[0].api_endpoint : null
}

output "region" {
  description = "formica を置いたリージョン。"
  value       = var.region
}

output "images" {
  description = "イメージの置き場。evaluator は固定層に属し、Terraform の apply role だけが置ける。"
  value = merge(
    { for k, v in aws_ecr_repository.this : k => v.repository_url },
    { for k, v in aws_ecr_repository.fixed : k => v.repository_url },
  )
}

output "database_admin_secret" {
  description = "RDS が Secrets Manager に置いた Aurora の管理者の秘密。deploy/database の一度きりの Job だけが読む。"
  value       = aws_rds_cluster.this.master_user_secret[0].secret_arn
}

output "vpc_cidr" {
  description = "formica の VPC の CIDR。評価の namespace は、ここにある Aurora と AWS の API の endpoint にだけ出る。"
  value       = aws_vpc.this.cidr_block
}

output "usage" {
  description = "Bedrock の呼び出しの記録の置き場と、そこで評価される候補の呼び出しを見分ける流す Job の役割の名前。"
  value = {
    bucket      = aws_s3_bucket.this["usage"].bucket
    prefix      = local.usage_prefix
    runner_role = aws_iam_role.pod["evaluation_runner"].name
  }
}

output "database_admin_reader_role" {
  description = "database の Job の namespace の ClusterSecretStore が assume して、管理者の秘密と利用者のパスワードを読む role。"
  value       = aws_iam_role.database_admin_secrets.arn
}

output "kubernetes_api_service_ip" {
  description = "cluster の中から Kubernetes の API に届く Service の IP。VPC CNI の NetworkPolicy は宛先を変える前のこの IP で通すかを決める。"
  # 試験の偽物の provider は cluster の network の設定を返さないので、そのときは null にする。本物の cluster はいつも返す。
  value = try(cidrhost(aws_eks_cluster.this.kubernetes_network_config[0].service_ipv4_cidr, 1), null)
}

output "kubernetes_dns_service_ip" {
  description = "cluster の DNS の Service の IP。EKS Auto Mode の DNS は Node の上で動いて kube-dns の Pod がないので、NetworkPolicy はこの IP で DNS を通す。"
  value       = try(cidrhost(aws_eks_cluster.this.kubernetes_network_config[0].service_ipv4_cidr, 10), null)
}

output "agent_role_arns" {
  description = "Agent の役割の IAM role。operator が ACK の PodIdentityAssociation で、役割の ServiceAccount に関連付ける。"
  value       = { for role in local.agent_roles : role => aws_iam_role.pod[role].arn }
}

output "ack_capability" {
  description = "EKS Capabilities の ACK の ARN。"
  value       = aws_eks_capability.ack.arn
}

output "bastion_instance_id" {
  description = "Session Manager の踏み台の instance。無ければ null。"
  value       = var.enable_operator_bastion ? aws_instance.bastion[0].id : null
}

output "fixed_layer_ci_roles" {
  description = "固定層を持つ製品のリポジトリの CI に渡す role。FIXED_LAYER_CI_ROLE と PROMPT_EVAL_ROLE の変数に書く。"
  value       = length(var.fixed_layer_repos) > 0 ? { fixed_layer_ci = aws_iam_role.fixed_layer_ci[0].arn, prompt_eval = aws_iam_role.prompt_eval[0].arn } : {}
}
