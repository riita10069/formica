# 固定層の境界、holdout、公開の口を、AWS を呼ばずに確かめる。provider は偽物に差し替え、
# terraform test が計画と偽物の apply の上で値を確かめるので、リソースは作られず課金もされない。
mock_provider "aws" {
  mock_data "aws_availability_zones" {
    defaults = { names = ["ap-northeast-1a", "ap-northeast-1c", "ap-northeast-1d"] }
  }
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }
  mock_data "aws_ssm_parameter" {
    defaults = { value = "ami-00000000000000000" }
  }
  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }
  mock_data "aws_iam_policy_document" {
    defaults = { json = "{\"Version\":\"2012-10-17\",\"Statement\":[]}" }
  }
  mock_resource "aws_sqs_queue" {
    defaults = { arn = "arn:aws:sqs:ap-northeast-1:000000000000:formica", url = "https://sqs.ap-northeast-1.amazonaws.com/000000000000/formica" }
  }
  mock_resource "aws_cloudwatch_event_bus" {
    defaults = { arn = "arn:aws:events:ap-northeast-1:000000000000:event-bus/formica" }
  }
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/formica" }
  }
  mock_resource "aws_kms_key" {
    defaults = { arn = "arn:aws:kms:ap-northeast-1:000000000000:key/formica" }
  }
  mock_resource "aws_s3_bucket" {
    defaults = { arn = "arn:aws:s3:::formica" }
  }
  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-northeast-1:000000000000:log-group:formica" }
  }
  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:000000000000:function:formica", invoke_arn = "arn:aws:apigateway:ap-northeast-1:lambda:path/formica" }
  }
  mock_resource "aws_eks_cluster" {
    defaults = { arn = "arn:aws:eks:ap-northeast-1:000000000000:cluster/formica" }
  }
  mock_resource "aws_secretsmanager_secret" {
    defaults = { arn = "arn:aws:secretsmanager:ap-northeast-1:000000000000:secret:formica-webhooks" }
  }
  mock_resource "aws_apigatewayv2_api" {
    defaults = { execution_arn = "arn:aws:execute-api:ap-northeast-1:000000000000:formica", api_endpoint = "https://formica.execute-api.ap-northeast-1.amazonaws.com" }
  }
  mock_resource "aws_rds_cluster" {
    defaults = { master_user_secret = [{ secret_arn = "arn:aws:secretsmanager:ap-northeast-1:000000000000:secret:rds-formica", kms_key_id = "", secret_status = "active" }] }
  }
  mock_resource "aws_ecr_repository" {
    defaults = { arn = "arn:aws:ecr:ap-northeast-1:000000000000:repository/formica" }
  }
}

override_resource {
  target = aws_iam_role.pod["judge"]
  values = { arn = "arn:aws:iam::000000000000:role/formica-judge" }
}

override_resource {
  target = aws_iam_role.pod["evaluation_runner"]
  values = { arn = "arn:aws:iam::000000000000:role/formica-evaluation-runner" }
}

override_resource {
  target = aws_iam_role.pod["evaluation_scorer"]
  values = { arn = "arn:aws:iam::000000000000:role/formica-evaluation-scorer" }
}

override_resource {
  target = aws_iam_role.pod["builder"]
  values = { arn = "arn:aws:iam::000000000000:role/formica-builder" }
}

override_resource {
  target = aws_iam_role.pod["planner"]
  values = { arn = "arn:aws:iam::000000000000:role/formica-planner" }
}

override_resource {
  target = aws_iam_role.pod["pm"]
  values = { arn = "arn:aws:iam::000000000000:role/formica-pm" }
}

override_resource {
  target = aws_iam_role.pod["triage"]
  values = { arn = "arn:aws:iam::000000000000:role/formica-triage" }
}

override_resource {
  target = aws_iam_role.pod["qa"]
  values = { arn = "arn:aws:iam::000000000000:role/formica-qa" }
}

override_resource {
  target = aws_iam_role.pod["meta"]
  values = { arn = "arn:aws:iam::000000000000:role/formica-meta" }
}

override_resource {
  target = aws_iam_role.pod["outer"]
  values = { arn = "arn:aws:iam::000000000000:role/formica-outer" }
}

override_resource {
  target = aws_sqs_queue.replay_scorer
  values = { arn = "arn:aws:sqs:ap-northeast-1:000000000000:formica-replay-scorer", url = "https://sqs.ap-northeast-1.amazonaws.com/000000000000/formica-replay-scorer" }
}

override_resource {
  target = aws_iam_role.fixed_layer_apply
  values = { arn = "arn:aws:iam::000000000000:role/formica-fixed-layer-apply" }
}

override_resource {
  target = aws_s3_bucket.this["holdout"]
  values = { arn = "arn:aws:s3:::formica-holdout" }
}

# 偽の provider ではどの bucket も同じ ARN になるので、記録の置き場も別の ARN にして見分ける。
override_resource {
  target = aws_s3_bucket.this["usage"]
  values = { arn = "arn:aws:s3:::formica-usage" }
}

override_resource {
  target = aws_s3_bucket.this["objects"]
  values = { arn = "arn:aws:s3:::formica-objects" }
}

variables {
  fixed_layer_apply_principals = ["arn:aws:iam::000000000000:role/fixed-layer-ci"]
}

# triage の Logs Insights は、許した log group にだけ問い合わせられる。StartQuery は log group の ARN を :* の付く形でも付かない形でも
# 照らすので、両方を許し、ほかの log group は許さない。
run "triage_queries_only_the_observed_log_groups" {
  command = apply

  variables {
    observed_log_groups = ["/aws/lambda/shop"]
  }

  assert {
    condition = anytrue([
      for st in jsondecode(aws_iam_role_policy.pod["triage"].policy).Statement :
      contains(flatten([st.Action]), "logs:StartQuery") && toset(flatten([st.Resource])) == toset([
        "arn:aws:logs:ap-northeast-1:000000000000:log-group:/aws/lambda/shop",
        "arn:aws:logs:ap-northeast-1:000000000000:log-group:/aws/lambda/shop:*",
      ])
    ])
    error_message = "triage's StartQuery must name each observed log group in both ARN forms, and no other log group"
  }
}

run "nothing_is_public_by_default" {
  command = apply

  assert {
    condition     = length(aws_apigatewayv2_api.webhook) == 0 && length(aws_lambda_function.webhook) == 0
    error_message = "the public webhook must not exist unless enable_public_webhooks is true"
  }
  assert {
    condition     = aws_eks_cluster.this.vpc_config[0].endpoint_public_access == false
    error_message = "the EKS API must stay private"
  }
  assert {
    condition     = alltrue([for i in aws_rds_cluster_instance.this : i.publicly_accessible == false])
    error_message = "Aurora must not be reachable from the internet"
  }
  assert {
    condition     = alltrue([for b in aws_s3_bucket_public_access_block.this : b.block_public_acls && b.block_public_policy && b.ignore_public_acls && b.restrict_public_buckets])
    error_message = "every bucket keeps all four public access blocks"
  }
}

run "only_the_apply_role_writes_the_fixed_layer" {
  command = apply

  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.fixed.policy).Statement :
      try(st.Sid, "") == "OnlyTheApplyRoleWrites" && st.Effect == "Deny" && st.Principal == "*" && contains(st.Action, "s3:PutObject") && contains(st.Action, "s3:DeleteObject") && st.Condition.ArnNotEquals["aws:PrincipalArn"] == aws_iam_role.fixed_layer_apply.arn
    ])
    error_message = "the fixed bucket must deny writes from everyone but the apply role"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.fixed.policy).Statement :
      try(st.Sid, "") == "OnlyTheScorerReadsBenchmarkScenarios" && st.Effect == "Deny" && st.Action == "s3:GetObject" &&
      contains(st.Condition.ArnNotEquals["aws:PrincipalArn"], aws_iam_role.pod["evaluation_scorer"].arn) &&
      alltrue([for r in ["builder", "planner", "pm", "evaluation_runner", "meta", "outer"] : !contains(st.Condition.ArnNotEquals["aws:PrincipalArn"], aws_iam_role.pod[r].arn)])
    ])
    error_message = "only the scorer may read the benchmark scenarios"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_ecr_repository_policy.fixed["evaluator"].policy).Statement :
      st.Effect == "Deny" && contains(st.Action, "ecr:PutImage") && st.Condition.ArnNotEquals["aws:PrincipalArn"] == aws_iam_role.fixed_layer_apply.arn
    ])
    error_message = "only the apply role may push the fixed evaluator image that judge, QA and the scorer run"
  }
  assert {
    condition = alltrue(flatten([
      for k, p in aws_iam_role_policy.pod : [for st in jsondecode(p.policy).Statement : !contains(flatten([st.Action]), "sts:AssumeRole")]
    ]))
    error_message = "no loop role may assume another role"
  }
  assert {
    condition     = length(setintersection(toset(var.fixed_layer_apply_principals), toset([for r in aws_iam_role.pod : r.arn]))) == 0
    error_message = "no loop role may be listed as a principal of the apply role"
  }
  assert {
    condition = alltrue([
      for r in aws_iam_role.pod :
      contains(jsondecode(aws_iam_role.fixed_layer_apply.assume_role_policy).Statement[0].Condition.ArnNotLike["aws:PrincipalArn"], r.arn)
    ])
    error_message = "the apply role's trust policy must refuse every loop role"
  }
}

run "only_the_connector_writes_event_bodies" {
  command = apply

  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.objects.policy).Statement :
      try(st.Sid, "") == "OnlyTheConnectorWritesEvents" && st.Effect == "Deny" && st.Principal == "*" && contains(st.Action, "s3:PutObject") &&
      st.Resource == "${aws_s3_bucket.this["objects"].arn}/events/*" && st.Condition.ArnNotEquals["aws:PrincipalArn"] == [aws_iam_role.pod["connector"].arn]
    ])
    error_message = "only the connector may write the bodies of events"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.objects.policy).Statement :
      try(st.Sid, "") == "OnlyEvaluationsWriteRuns" && st.Effect == "Deny" && contains(st.Resource, "${aws_s3_bucket.this["objects"].arn}/evaluations/runs/*") &&
      contains(st.Resource, "${aws_s3_bucket.this["objects"].arn}/evaluations/locks/*") && length(st.Condition.ArnNotEquals["aws:PrincipalArn"]) == 4
    ])
    error_message = "only the evaluation jobs and the roles that start them may write an evaluation's place"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.objects.policy).Statement :
      try(st.Sid, "") == "OnlyTheRunnerReports" && st.Resource == "${aws_s3_bucket.this["objects"].arn}/evaluations/runs/*/report.json" && st.Condition.ArnNotEquals["aws:PrincipalArn"] == aws_iam_role.pod["evaluation_runner"].arn
    ])
    error_message = "only the runner may write a run's report"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.objects.policy).Statement :
      try(st.Sid, "") == "OnlyTheScorerNamesReplays" && contains(flatten([st.Resource]), "${aws_s3_bucket.this["objects"].arn}/evaluations/runs/*/replay.json") && contains(flatten([st.Resource]), "${aws_s3_bucket.this["objects"].arn}/evaluations/runs/*/stop.json") && st.Condition.ArnNotEquals["aws:PrincipalArn"] == aws_iam_role.pod["evaluation_scorer"].arn
    ])
    error_message = "only the scorer names the replay of an evaluation"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.objects.policy).Statement :
      try(st.Sid, "") == "OnlyThePmWritesSpecs" && st.Effect == "Deny" && st.Resource == "${aws_s3_bucket.this["objects"].arn}/specs/*" && st.Condition.ArnNotEquals["aws:PrincipalArn"] == aws_iam_role.pod["pm"].arn
    ])
    error_message = "only the PM may write specs"
  }
  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.pod["builder"].policy).Statement :
      !contains(flatten([st.Action]), "s3:PutObject") || flatten([st.Resource]) == ["${aws_s3_bucket.this["objects"].arn}/bundles/builder-*", "${aws_s3_bucket.this["objects"].arn}/bases/builder/*"]
    ])
    error_message = "the builder may write only the bundles of its own work trees and of the bases it fetched itself"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.objects.policy).Statement :
      try(st.Sid, "") == "OnlyTheScorerReadsVerdicts" && st.Effect == "Deny" && st.Action == "s3:GetObject" && st.Resource == "${aws_s3_bucket.this["objects"].arn}/evaluations/scores/*/verdicts/*" &&
      contains(st.Condition.ArnNotEquals["aws:PrincipalArn"], aws_iam_role.pod["evaluation_scorer"].arn) && length(st.Condition.ArnNotEquals["aws:PrincipalArn"]) == 2
    ])
    error_message = "the names of the scoring scenarios in the evaluation judge's observations must be readable by the scorer only"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_iam_role_policy.pod["evaluation_scorer"].policy).Statement :
      st.Action == "s3:DeleteObject" && st.Resource == "${aws_s3_bucket.this["objects"].arn}/evaluations/runs/*"
    ])
    error_message = "the scorer must be able to clear a run's place once it has scored it"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.objects.policy).Statement :
      try(st.Sid, "") == "OnlyStartersWriteMarks" && contains(st.Resource, "${aws_s3_bucket.this["objects"].arn}/evaluations/locks/*") && length(st.Condition.ArnNotEquals["aws:PrincipalArn"]) == 2
    ])
    error_message = "only Outer and Meta may write the evaluation ids and marks the scorer counts spending from"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.objects.policy).Statement :
      try(st.Sid, "") == "OnlyStartersWriteMarks" && contains(st.Resource, "${aws_s3_bucket.this["objects"].arn}/evaluations/configs/*") && length(st.Condition.ArnNotEquals["aws:PrincipalArn"]) == 2
    ])
    error_message = "only Outer and Meta may write the config copies a Meta candidate's replay runs with"
  }
}

run "vpc_endpoints_and_dns_reach_only_what_formica_uses" {
  command = apply

  assert {
    condition = alltrue([
      for name in ["events", "sqs", "secretsmanager", "logs", "kms"] :
      jsondecode(aws_vpc_endpoint.interface[name].policy).Statement[0].Condition.StringEquals["aws:ResourceAccount"] == "000000000000"
    ])
    error_message = "endpoints that can name other accounts' resources must reach only this account's"
  }
  assert {
    condition = alltrue([
      for name in ["ecr.api", "ecr.dkr"] : alltrue([
        for st in jsondecode(aws_vpc_endpoint.interface[name].policy).Statement :
        try(st.Condition.StringEquals["aws:ResourceAccount"], "") == "000000000000" || !anytrue([for a in st.Action : contains(["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "*"], a)])
      ])
    ])
    error_message = "ECR must take pushes only for this account's repositories"
  }
  assert {
    condition = alltrue([
      for name in ["bedrock-runtime", "sts"] :
      jsondecode(aws_vpc_endpoint.interface[name].policy).Statement[0].Condition.StringEquals["aws:PrincipalAccount"] == "000000000000"
    ])
    error_message = "Bedrock and STS must answer only this account's principals"
  }
  assert {
    condition = alltrue([
      for p in [aws_vpc_endpoint.s3.policy, aws_vpc_endpoint.s3_interface.policy] :
      alltrue([for st in jsondecode(p).Statement : try(st.Condition.StringEquals["aws:ResourceAccount"], "") == "000000000000" || (st.Action == "s3:GetObject" && (endswith(st.Resource, "-starport-layer-bucket/*") || startswith(st.Resource, "arn:aws:s3:::prod-registry-k8s-io-")))])
    ])
    error_message = "S3 must reach only this account's buckets and the image layers of ECR and registry.k8s.io, read-only"
  }
  assert {
    condition     = aws_route53_resolver_firewall_rule.block.action == "BLOCK" && aws_route53_resolver_firewall_rule.allow.priority < aws_route53_resolver_firewall_rule.block.priority
    error_message = "the DNS firewall must answer only the allowed names and block the rest"
  }
  assert {
    condition     = aws_route53_resolver_firewall_domain_list.everything.domains == toset(["*."]) && aws_route53_resolver_firewall_rule_group_association.this.vpc_id == aws_vpc.this.id
    error_message = "the DNS firewall must cover every other name in formica's VPC"
  }
}

run "only_bedrock_writes_and_only_the_scorer_reads_what_candidates_spent" {
  command = apply

  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.usage.policy).Statement :
      try(st.Sid, "") == "OnlyBedrockWrites" && st.Effect == "Deny" && contains(st.Action, "s3:PutObject") && st.Condition.StringNotEquals["aws:PrincipalServiceName"] == "bedrock.amazonaws.com"
    ])
    error_message = "only Bedrock may write the invocation logs"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.usage.policy).Statement :
      try(st.Sid, "") == "OnlyTheScorerReads" && st.Effect == "Deny" && st.Action == "s3:GetObject" &&
      contains(st.Condition.ArnNotEquals["aws:PrincipalArn"], aws_iam_role.pod["evaluation_scorer"].arn) && length(st.Condition.ArnNotEquals["aws:PrincipalArn"]) == 2
    ])
    error_message = "only the scorer and the apply role may read the invocation logs"
  }
  assert {
    condition     = aws_bedrock_model_invocation_logging_configuration.this.logging_config[0].s3_config[0].bucket_name == aws_s3_bucket.this["usage"].id
    error_message = "Bedrock must log invocations to the usage bucket"
  }
  assert {
    condition = alltrue(flatten([
      for role in ["evaluation_runner", "builder", "meta"] : [
        for st in jsondecode(aws_iam_role_policy.pod[role].policy).Statement :
        !contains(flatten([st.Resource]), "${aws_s3_bucket.this["usage"].arn}/*")
      ]
    ]))
    error_message = "the evaluated formica must not reach the record of what it spent"
  }
  assert {
    condition = alltrue(flatten([
      for role in ["evaluation_runner", "evaluation_scorer"] : [
        for st in jsondecode(aws_iam_role_policy.pod[role].policy).Statement : [
          for r in flatten([st.Resource]) : !startswith(r, "${aws_s3_bucket.this["objects"].arn}/bundles/") || r == "${aws_s3_bucket.this["objects"].arn}/bundles/meta*"
        ]
      ]
    ]))
    error_message = "the evaluation jobs may read only the Meta candidate's bundles, never production builders' work"
  }
  assert {
    condition = alltrue(flatten([
      for role in ["triage", "judge"] : [
        for st in jsondecode(aws_iam_role_policy.pod[role].policy).Statement : !contains(flatten([st.Action]), "s3:PutObject") || alltrue([for r in flatten([st.Resource]) : !startswith(r, aws_s3_bucket.this["objects"].arn) || (role == "judge" && r == "${aws_s3_bucket.this["objects"].arn}/bases/judge/*")])
      ]
    ]))
    error_message = "triage only reads the objects bucket, and the judge writes only the pull request heads it fetched itself"
  }
  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.pod["builder"].policy).Statement : alltrue([
        for r in flatten([st.Resource]) : !startswith(r, aws_s3_bucket.this["objects"].arn) || contains(["${aws_s3_bucket.this["objects"].arn}/bundles/builder-*", "${aws_s3_bucket.this["objects"].arn}/bases/*", "${aws_s3_bucket.this["objects"].arn}/bases/builder/*"], r)
      ])
    ])
    error_message = "the builder reads and writes only its work trees and the bases, never the event bodies"
  }
}

run "only_humans_and_the_apply_role_push_images" {
  command = apply

  variables {
    image_push_principals = ["arn:aws:iam::000000000000:role/human-cd"]
  }

  assert {
    condition = alltrue([
      for repo, p in aws_ecr_repository_policy.this : anytrue([
        for st in jsondecode(p.policy).Statement :
        st.Effect == "Deny" && st.Principal == "*" && contains(st.Action, "ecr:PutImage") &&
        toset(st.Condition.ArnNotEquals["aws:PrincipalArn"]) == toset([aws_iam_role.fixed_layer_apply.arn, "arn:aws:iam::000000000000:role/human-cd"])
      ])
    ])
    error_message = "only the human CD and the apply role may push the harness, sandbox and operator images"
  }
  assert {
    condition     = length(aws_ecr_repository_policy.this) == length(aws_ecr_repository.this)
    error_message = "every image repository needs the push policy"
  }
  assert {
    condition = alltrue(flatten([
      for role, p in aws_iam_role_policy.pod : [
        for st in jsondecode(p.policy).Statement :
        st.Effect != "Allow" || length(setintersection(toset(flatten([st.Action])), toset(concat(local.image_writes, ["ecr:*", "*"])))) == 0
      ]
    ]))
    error_message = "no pod role may push or delete images"
  }
}

run "the_holdout_only_grows_and_only_the_judge_reads_it" {
  command = apply

  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.holdout.policy).Statement :
      try(st.Sid, "") == "NobodyDeletes" && st.Effect == "Deny" && st.Principal == "*" && contains(st.Action, "s3:DeleteObject") && try(st.Condition, null) == null
    ])
    error_message = "nobody may delete from the holdout"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.holdout.policy).Statement :
      try(st.Sid, "") == "WritesNeverOverwrite" && st.Effect == "Deny" && st.Action == "s3:PutObject" && st.Condition.Null["s3:if-none-match"] == "true"
    ])
    error_message = "writes to the holdout must never overwrite"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.holdout.policy).Statement :
      try(st.Sid, "") == "OnlyTheScorerWritesEvaluations" && st.Effect == "Deny" && st.Resource == "${aws_s3_bucket.this["holdout"].arn}/evaluations/*" &&
      st.Condition.ArnNotEquals["aws:PrincipalArn"] == aws_iam_role.pod["evaluation_scorer"].arn
    ])
    error_message = "only the scorer may write an evaluation's holdout"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.holdout.policy).Statement :
      try(st.Sid, "") == "OnlyJudgeAndEvaluationRead" && st.Effect == "Deny" && st.Action == "s3:GetObject" &&
      contains(st.Condition.ArnNotEquals["aws:PrincipalArn"], aws_iam_role.pod["judge"].arn) &&
      contains(st.Condition.ArnNotEquals["aws:PrincipalArn"], aws_iam_role.pod["evaluation_scorer"].arn) &&
      alltrue([for r in ["builder", "planner", "pm", "triage", "qa", "outer", "meta", "evaluation_runner"] : !contains(st.Condition.ArnNotEquals["aws:PrincipalArn"], aws_iam_role.pod[r].arn)])
    ])
    error_message = "only the judge and the fixed scorer may read the holdout"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.holdout.policy).Statement :
      try(st.Sid, "") == "OnlyTheScorerReadsEvaluations" && st.Effect == "Deny" && st.Action == "s3:GetObject" &&
      st.Resource == "${aws_s3_bucket.this["holdout"].arn}/evaluations/*" &&
      !contains(st.Condition.ArnNotEquals["aws:PrincipalArn"], aws_iam_role.pod["judge"].arn) &&
      contains(st.Condition.ArnNotEquals["aws:PrincipalArn"], aws_iam_role.pod["evaluation_scorer"].arn)
    ])
    error_message = "the benchmark scenarios copied into an evaluation's holdout must be readable by the scorer only"
  }
  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.pod["qa"].policy).Statement :
      !contains(flatten([st.Action]), "s3:PutObject") || try(st.Condition.StringEquals["s3:if-none-match"], "") == "*"
    ])
    error_message = "QA may only add new keys to the holdout"
  }
  assert {
    condition = alltrue(flatten([
      for role in ["builder", "planner", "pm", "triage", "qa", "evaluation_runner"] : [
        for st in jsondecode(aws_iam_role_policy.pod[role].policy).Statement :
        !(contains(flatten([st.Action]), "s3:GetObject") && contains(flatten([st.Resource]), "${aws_s3_bucket.this["holdout"].arn}/*"))
      ]
    ]))
    error_message = "the builder, planner, PM, triage, QA and the evaluated formica must not read the holdout"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_s3_bucket_policy.objects.policy).Statement :
      try(st.Sid, "") == "OnlyTheScorerWritesScores" && st.Effect == "Deny" && contains(st.Action, "s3:PutObject") &&
      st.Condition.ArnNotEquals["aws:PrincipalArn"] == aws_iam_role.pod["evaluation_scorer"].arn
    ])
    error_message = "only the fixed scorer may write evaluation scores"
  }
  assert {
    condition     = aws_eks_pod_identity_association.pod["evaluation_runner"].namespace == "formica-evaluation" && aws_eks_pod_identity_association.pod["evaluation_scorer"].namespace == "formica-evaluation"
    error_message = "the evaluation roles belong to the evaluation namespace"
  }
  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.pod["evaluation_runner"].policy).Statement :
      !contains(flatten([st.Action]), "s3:PutObject") || alltrue([for r in flatten([st.Resource]) : endswith(r, "/evaluations/runs/*")])
    ])
    error_message = "the evaluated formica may write only its own evaluation runs, never the live objects"
  }
  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.pod["evaluation_runner"].policy).Statement :
      !contains(flatten([st.Resource]), aws_sqs_queue.replay_scorer.arn)
    ])
    error_message = "the evaluated formica must not read or delete the scorer's replay"
  }
  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.pod["evaluation_runner"].policy).Statement : !contains(flatten([st.Action]), "events:StartReplay")
    ])
    error_message = "only the scorer may start a replay, so the evaluated formica cannot flood the scorer's queue"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_iam_role_policy.pod["evaluation_scorer"].policy).Statement :
      contains(flatten([st.Action]), "events:StartReplay") &&
      contains(flatten([st.Resource]), aws_cloudwatch_event_archive.formica.arn) &&
      contains(flatten([st.Resource]), aws_cloudwatch_event_bus.formica.arn) &&
      anytrue([for r in flatten([st.Resource]) : endswith(r, ":replay/formica-*")])
    ])
    error_message = "the scorer needs StartReplay on the archive, the bus it replays into and its replays"
  }
}

run "the_sandbox_gets_no_aws_identity" {
  command = apply

  assert {
    condition     = alltrue([for a in aws_eks_pod_identity_association.pod : !strcontains(a.service_account, "sandbox")])
    error_message = "the sandbox service account must not have Pod Identity"
  }
  assert {
    condition     = !contains(keys(aws_iam_role_policy.pod), "publisher")
    error_message = "no role pushes and merges for the others; each role writes to GitHub with its own App"
  }
  # builder は自分の取った土台にしか書けず、judge が採点する PR の head の bundle を先に置けない。
  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.pod["builder"].policy).Statement : !contains(flatten([st.Action]), "s3:PutObject") || !contains(flatten([st.Resource]), "${aws_s3_bucket.this["objects"].arn}/bases/judge/*")
    ])
    error_message = "the builder must not write the bundles the judge scores"
  }
}

run "webhooks_appear_only_when_asked_for" {
  command = apply

  variables {
    enable_public_webhooks = true
    webhook_lambda_zip     = "tests/empty.zip"
  }

  assert {
    condition     = length(aws_apigatewayv2_api.webhook) == 1 && length(aws_lambda_function.webhook) == 1
    error_message = "enable_public_webhooks must create the webhook"
  }
  # Isengard の Palisade は authorizer の無い HTTP API の route を見つけて ticket にする。どの route も鍵を確かめる authorizer を通す。
  assert {
    condition     = alltrue([for r in aws_apigatewayv2_route.webhook : r.authorization_type == "CUSTOM" && r.authorizer_id == aws_apigatewayv2_authorizer.webhook[0].id])
    error_message = "every public webhook route must go through the authorizer"
  }
  assert {
    condition     = aws_apigatewayv2_authorizer.webhook[0].identity_sources == toset(["$request.querystring.key"])
    error_message = "the authorizer must ask for the URL key, so requests without it never reach the Lambda"
  }
  assert {
    condition     = aws_lambda_function.webhook[0].environment[0].variables["FORMICA_WEBHOOK_SECRET_ID"] == aws_secretsmanager_secret.this["webhooks"].name
    error_message = "the Lambda must read the webhook secrets Terraform creates"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_iam_role_policy.webhook[0].policy).Statement :
      st.Action == "secretsmanager:GetSecretValue" && st.Resource == aws_secretsmanager_secret.this["webhooks"].arn
    ])
    error_message = "the Lambda may read only the webhook secrets"
  }
  assert {
    condition = anytrue([
      for st in jsondecode(aws_kms_key_policy.this.policy).Statement :
      st.Principal == { Service = "logs.ap-northeast-1.amazonaws.com" } && contains(st.Action, "kms:GenerateDataKey*") &&
      anytrue([for arn in st.Condition.ArnLike["kms:EncryptionContext:aws:logs:arn"] : endswith(arn, "log-group:/aws/lambda/formica-*")]) &&
      startswith(aws_cloudwatch_log_group.webhook[0].name, "/aws/lambda/formica-")
    ])
    error_message = "CloudWatch Logs must be allowed to use the key for the webhook's log group"
  }
}

run "nodes_come_from_auto_mode_and_the_node_role_cannot_rewire_the_vpc" {
  command = apply

  assert {
    condition     = aws_eks_cluster.this.compute_config[0].enabled && toset(aws_eks_cluster.this.compute_config[0].node_pools) == toset(["general-purpose", "system"]) && aws_eks_cluster.this.storage_config[0].block_storage[0].enabled
    error_message = "EKS Auto Mode provides every node, the Nitro Sandbox runtime class and block storage"
  }
  assert {
    condition     = !contains([for a in aws_iam_role_policy_attachment.auto_node : a.policy_arn], "arn:aws:iam::aws:policy/AmazonEKS_CNI_Policy") && contains([for a in aws_iam_role_policy_attachment.auto_node : a.policy_arn], "arn:aws:iam::aws:policy/AmazonEKSWorkerNodeMinimalPolicy")
    error_message = "the node role, which a sandbox guest may reach through IMDS, must not be able to rewire the VPC"
  }
}

run "replays_stay_out_of_the_live_inbox" {
  command = apply

  assert {
    condition     = jsondecode(aws_cloudwatch_event_rule.inbox.event_pattern)["replay-name"] == [{ exists = false }]
    error_message = "replayed events must not reach the live inbox"
  }
  assert {
    condition     = jsondecode(aws_cloudwatch_event_rule.replay.event_pattern)["replay-name"] == [{ exists = true }] && aws_cloudwatch_event_rule.replay.event_bus_name == aws_cloudwatch_event_bus.formica.name
    error_message = "replays go back to the archived bus and only the replay rule picks them up"
  }
}

run "unused_capacity_scales_to_zero" {
  command = apply

  # Auto Mode の Karpenter は、Pod の無い node を手放す。sandbox の node も、要る間だけ出る。
  assert {
    condition     = aws_eks_cluster.this.compute_config[0].enabled
    error_message = "nodes must come and go with the Pods through Auto Mode"
  }
  assert {
    condition     = aws_rds_cluster.this.serverlessv2_scaling_configuration[0].min_capacity == 0
    error_message = "Aurora must be able to pause once formica is stopped and nobody is connected"
  }
}

run "nitro_sandbox_needs_kubernetes_1_36" {
  command = plan

  variables {
    kubernetes_version = "1.35"
  }

  expect_failures = [var.kubernetes_version]
}

run "ack_only_associates_the_agent_roles_and_only_the_web_proxy_reaches_agentcore" {
  command = apply

  # Agent の役割の関連付けは operator が ACK で作るので、Terraform は Agent ではない ServiceAccount だけを関連付ける。
  assert {
    condition     = length(setintersection(keys(aws_eks_pod_identity_association.pod), ["triage", "pm", "qa", "planner", "builder", "judge", "outer", "meta", "secretary"])) == 0
    error_message = "the operator associates the agent roles through ACK"
  }
  # ACK の role は関連付けを作り、formica の役割の role を渡せるだけで、IAM の role や権限は作れない。
  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.ack_capability.policy).Statement : alltrue([for a in flatten([st.Action]) : startswith(a, "eks:") || contains(["iam:PassRole", "iam:GetRole"], a)])
    ])
    error_message = "the ACK capability role may only manage Pod Identity associations and pass the agent roles"
  }
  assert {
    condition     = aws_eks_capability.ack.type == "ACK" && aws_eks_capability.ack.delete_propagation_policy == "RETAIN"
    error_message = "ACK runs as an EKS capability"
  }
  # AgentCore の検索とブラウザを呼べるのは web の proxy の role だけ。どの役割の role も、読んでよいサイトの確かめを迂回して直接呼べない。
  assert {
    condition = alltrue([
      for role, policy in aws_iam_role_policy.pod : role == "web" || alltrue([for st in jsondecode(policy.policy).Statement : !anytrue([for a in flatten([st.Action]) : startswith(a, "bedrock-agentcore:")])])
    ])
    error_message = "only the web proxy may call AgentCore"
  }
  assert {
    condition     = anytrue([for st in jsondecode(aws_iam_role_policy.pod["web"].policy).Statement : contains(flatten([st.Action]), "bedrock-agentcore:InvokeWebSearch")])
    error_message = "the web proxy searches through AgentCore"
  }
  assert {
    condition     = contains(keys(aws_vpc_endpoint.interface), "bedrock-agentcore")
    error_message = "the web proxy reaches AgentCore through the VPC"
  }
}

run "the_bastion_appears_only_when_asked_for_and_takes_no_inbound_traffic" {
  command = apply

  assert {
    condition     = length(aws_instance.bastion) == 0
    error_message = "no bastion by default"
  }
}

run "an_asked_for_bastion_has_no_public_ip_and_no_inbound_rule" {
  command = apply

  variables {
    enable_operator_bastion = true
  }

  assert {
    condition     = aws_instance.bastion[0].associate_public_ip_address == false && aws_instance.bastion[0].metadata_options[0].http_tokens == "required"
    error_message = "the bastion stays private and uses IMDSv2"
  }
  assert {
    condition     = length(aws_security_group.bastion[0].ingress) == 0
    error_message = "the bastion accepts no inbound traffic; Session Manager reaches it from the inside"
  }
}

run "the_dispatcher_only_reads_the_fixed_layer" {
  command = apply

  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.pod["dispatcher"].policy).Statement :
      alltrue([for a in flatten([st.Action]) : contains(["kms:Decrypt", "kms:GenerateDataKey", "s3:GetObject", "s3:ListBucket"], a)]) &&
      alltrue([for r in flatten([st.Resource]) : r == aws_kms_key.this.arn || startswith(r, aws_s3_bucket.this["fixed"].arn)])
    ])
    error_message = "the dispatcher may only read the fixed layer"
  }
}

run "the_credential_proxy_only_reads_the_fixed_layer" {
  command = apply

  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.pod["credentials"].policy).Statement :
      alltrue([for a in flatten([st.Action]) : contains(["kms:Decrypt", "kms:GenerateDataKey", "s3:GetObject", "s3:ListBucket"], a)]) &&
      alltrue([for r in flatten([st.Resource]) : r == aws_kms_key.this.arn || startswith(r, aws_s3_bucket.this["fixed"].arn)])
    ])
    error_message = "the credential proxy may only read the fixed layer for its stop switch"
  }
}

# secretary は objects の bucket を読まない。書けるのは、話す人が確かめた頼みの本文の置き場だけ。
run "the_secretary_only_writes_request_bodies_to_the_objects_bucket" {
  command = apply

  assert {
    condition = alltrue([
      for st in jsondecode(aws_iam_role_policy.pod["secretary"].policy).Statement :
      alltrue([for r in flatten([st.Resource]) : !startswith(r, aws_s3_bucket.this["objects"].arn) || (r == "${aws_s3_bucket.this["objects"].arn}/events/secretary%3A*" && flatten([st.Action]) == ["s3:PutObject"])])
    ])
    error_message = "the secretary may only put request bodies under events/secretary: in the objects bucket"
  }
}
