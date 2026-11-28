# 固定層を持つ製品のリポジトリの CI が、GitHub の OIDC で引き受ける role。製品のリポジトリの .formica は、main に入ったら CI が
# 固定層の apply role で S3 に置く。PR の run は PR の head の workflow のファイルで動き、書き込める協力者は workflow を書き換えた
# PR でどの手順でも流せるので、守るのは role の信頼の条件だけになる。apply に届く role は、main だけに deploy できる GitHub の
# environment fixed-layer の run にだけ渡し、PR の run には Bedrock を呼ぶことのほかは何もできない role を渡す。
resource "aws_iam_openid_connect_provider" "github" {
  count          = length(var.fixed_layer_repos) > 0 ? 1 : 0
  url            = "https://token.actions.githubusercontent.com"
  client_id_list = ["sts.amazonaws.com"]
}

locals {
  github_oidc      = length(var.fixed_layer_repos) > 0 ? aws_iam_openid_connect_provider.github[0].arn : ""
  state_bucket_arn = "arn:${data.aws_partition.current.partition}:s3:::${var.name}-tfstate-${data.aws_caller_identity.current.account_id}"
}

resource "aws_iam_role" "fixed_layer_ci" {
  count = length(var.fixed_layer_repos) > 0 ? 1 : 0
  name  = "${var.name}-fixed-layer-ci"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = local.github_oidc }
      Condition = {
        StringEquals = {
          "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com"
          "token.actions.githubusercontent.com:sub" = [for repo in var.fixed_layer_repos : "repo:${repo}:environment:fixed-layer"]
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "fixed_layer_ci" {
  count = length(var.fixed_layer_repos) > 0 ? 1 : 0
  role  = aws_iam_role.fixed_layer_ci[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "sts:AssumeRole", Resource = aws_iam_role.fixed_layer_apply.arn },
      # 固定層の apply の state だけを読み書きする。基盤の state には触れない。
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], Resource = "${local.state_bucket_arn}/fixed-layer/*" },
      { Effect = "Allow", Action = "s3:ListBucket", Resource = local.state_bucket_arn, Condition = { StringLike = { "s3:prefix" = ["fixed-layer/*"] } } },
    ]
  })
}

resource "aws_iam_role" "prompt_eval" {
  count = length(var.fixed_layer_repos) > 0 ? 1 : 0
  name  = "${var.name}-prompt-eval"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRoleWithWebIdentity"
      Principal = { Federated = local.github_oidc }
      Condition = {
        StringEquals = { "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" }
        StringLike   = { "token.actions.githubusercontent.com:sub" = [for repo in var.fixed_layer_repos : "repo:${repo}:pull_request"] }
      }
    }]
  })
}

resource "aws_iam_role_policy" "prompt_eval" {
  count = length(var.fixed_layer_repos) > 0 ? 1 : 0
  role  = aws_iam_role.prompt_eval[0].id
  policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock:Converse", "bedrock:ConverseStream"], Resource = "*" }]
  })
}
