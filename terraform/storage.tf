# formica の S3。どれもインターネットには出さず、TLS でしか読み書きさせない。
# objects はイベントの本文、git bundle、plan、spec、評価の結果、決定ログ。fixed は固定層。holdout は QA の scenario。
locals {
  buckets = {
    objects = "${var.name}-objects-${data.aws_caller_identity.current.account_id}"
    fixed   = "${var.name}-fixed-${data.aws_caller_identity.current.account_id}"
    holdout = "${var.name}-holdout-${data.aws_caller_identity.current.account_id}"
    # Bedrock が AWS の側で書く、モデルの呼び出しの記録。採点する Job が、評価される候補の使ったお金をここから数える。
    usage = "${var.name}-usage-${data.aws_caller_identity.current.account_id}"
  }
  usage_prefix = "AWSLogs/${data.aws_caller_identity.current.account_id}/BedrockModelInvocationLogs/${var.region}/"
}

resource "aws_s3_bucket" "this" {
  for_each = local.buckets
  bucket   = each.value
}

resource "aws_s3_bucket_public_access_block" "this" {
  for_each                = aws_s3_bucket.this
  bucket                  = each.value.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_ownership_controls" "this" {
  for_each = aws_s3_bucket.this
  bucket   = each.value.id

  rule {
    object_ownership = "BucketOwnerEnforced"
  }
}

resource "aws_s3_bucket_server_side_encryption_configuration" "this" {
  for_each = aws_s3_bucket.this
  bucket   = each.value.id

  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm     = "aws:kms"
      kms_master_key_id = aws_kms_key.this.arn
    }
    bucket_key_enabled = true
  }
}

# 固定層と holdout は版を残し、誤って消しても戻せるようにする。
resource "aws_s3_bucket_versioning" "protected" {
  for_each = { for k, v in aws_s3_bucket.this : k => v if k != "objects" }
  bucket   = each.value.id

  versioning_configuration {
    status = "Enabled"
  }
}

# 作業ツリーの bundle とイベントの本文は、使い終わったら消えるようにしてコストを抑える。
resource "aws_s3_bucket_lifecycle_configuration" "objects" {
  bucket = aws_s3_bucket.this["objects"].id

  rule {
    id     = "expire-bundles"
    status = "Enabled"
    filter {
      prefix = "bundles/"
    }
    expiration {
      days = 30
    }
  }

  rule {
    id     = "expire-event-bodies"
    status = "Enabled"
    filter {
      prefix = "events/"
    }
    expiration {
      days = 400
    }
  }
}

locals {
  apply_role_arn = aws_iam_role.fixed_layer_apply.arn
  deny_insecure = {
    Sid       = "DenyInsecureTransport"
    Effect    = "Deny"
    Principal = "*"
    Action    = "s3:*"
    Resource  = []
    Condition = { Bool = { "aws:SecureTransport" = "false" } }
  }
}

# 評価の点は、固定層のイメージで動く採点の Job だけが書ける。評価される formica は同じ bucket に書けても、点の置き場には書けない。
resource "aws_s3_bucket_policy" "objects" {
  bucket = aws_s3_bucket.this["objects"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      merge(local.deny_insecure, { Resource = [aws_s3_bucket.this["objects"].arn, "${aws_s3_bucket.this["objects"].arn}/*"] }),
      {
        Sid       = "OnlyTheScorerWritesScores"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:PutObject", "s3:DeleteObject"]
        Resource  = "${aws_s3_bucket.this["objects"].arn}/evaluations/scores/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.pod["evaluation_scorer"].arn } }
      },
      {
        # 評価の judge の観察は、採点にだけ使う scenario の名前を鍵に持つ。固定層のベンチマークの scenario は採点する Job の
        # ほかは読めないので、その名前を並べた観察も、採点する Job と apply role のほかには読ませない。
        Sid       = "OnlyTheScorerReadsVerdicts"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.this["objects"].arn}/evaluations/scores/*/verdicts/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = [aws_iam_role.pod["evaluation_scorer"].arn, local.apply_role_arn] } }
      },
      {
        # spec は PM が書き、Inner Loop が QA と planner への依頼に入れる。ほかの役割が書き換えると、固定層の QA が書く holdout の
        # scenario を、書いた側の都合に寄せられる。
        Sid       = "OnlyThePmWritesSpecs"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:PutObject", "s3:DeleteObject"]
        Resource  = "${aws_s3_bucket.this["objects"].arn}/specs/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.pod["pm"].arn } }
      },
      {
        # 評価の一回の置き場は、評価の Job と評価を始める Outer と Meta のほかは書けない。builder のような本番の役割が、
        # 比べる相手の評価の報告や、評価の id と印を先回りして書き、採否を動かせないようにする。
        Sid       = "OnlyEvaluationsWriteRuns"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:PutObject", "s3:DeleteObject"]
        Resource  = ["${aws_s3_bucket.this["objects"].arn}/evaluations/runs/*", "${aws_s3_bucket.this["objects"].arn}/evaluations/ids/*", "${aws_s3_bucket.this["objects"].arn}/evaluations/locks/*"]
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = [for r in ["evaluation_runner", "evaluation_scorer", "outer", "meta"] : aws_iam_role.pod[r].arn] } }
      },
      {
        # 評価の id と印と設定の写しは、評価を始める Outer と Meta だけが書く。印の時刻は、採点する Job が候補の費用を数える区間の
        # 始まりになる。設定の写しは、Meta の候補の再生が比べる今の版と同じ設定で流れるよう読むもので、本番の役割が書き換えると
        # 候補を別の設定で流させられる。
        Sid       = "OnlyStartersWriteMarks"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:PutObject", "s3:DeleteObject"]
        Resource  = ["${aws_s3_bucket.this["objects"].arn}/evaluations/ids/*", "${aws_s3_bucket.this["objects"].arn}/evaluations/locks/*", "${aws_s3_bucket.this["objects"].arn}/evaluations/configs/*"]
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = [for r in ["outer", "meta"] : aws_iam_role.pod[r].arn] } }
      },
      {
        # 流す Job の報告は流す Job だけが書く。評価を始める側も書けない。
        Sid       = "OnlyTheRunnerReports"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.this["objects"].arn}/evaluations/runs/*/report.json"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.pod["evaluation_runner"].arn } }
      },
      {
        # 再生の名前は採点する Job だけが書く。流す Job で動く builder のコードが先に置くと、採点する Job が再生を始められず、
        # 今の版の再生が毎週失敗して候補を流せなくなる。
        Sid       = "OnlyTheScorerNamesReplays"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        # 止める印も採点する Job だけが置く。流す Job の候補が自分で消したり書き換えたりして、止められないようにはできない。
        Resource  = ["${aws_s3_bucket.this["objects"].arn}/evaluations/runs/*/replay.json", "${aws_s3_bucket.this["objects"].arn}/evaluations/runs/*/stop.json"]
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.pod["evaluation_scorer"].arn } }
      },
      {
        # イベントの本文は、信頼する人の言葉として triage や Outer に読まれる。書けるのは受け口だけにし、builder のような
        # 役割が本文を書き換えて、信頼する人が言ったことにできないようにする。
        Sid       = "OnlyTheConnectorWritesEvents"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:PutObject", "s3:DeleteObject"]
        Resource  = "${aws_s3_bucket.this["objects"].arn}/events/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = concat([aws_iam_role.pod["connector"].arn], aws_iam_role.webhook[*].arn) } }
      },
    ]
  })
}

# 固定層に書き込めるのは Terraform の apply に使う role だけ。どのループの role もこの role を assume できない。
# loops.md のとおり、この境界は prompt ではなく IAM で守る。
resource "aws_s3_bucket_policy" "fixed" {
  bucket = aws_s3_bucket.this["fixed"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      merge(local.deny_insecure, { Resource = [aws_s3_bucket.this["fixed"].arn, "${aws_s3_bucket.this["fixed"].arn}/*"] }),
      {
        Sid       = "OnlyTheApplyRoleWrites"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion", "s3:PutBucketPolicy", "s3:PutObjectAcl"]
        Resource  = [aws_s3_bucket.this["fixed"].arn, "${aws_s3_bucket.this["fixed"].arn}/*"]
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = local.apply_role_arn } }
      },
      {
        # ベンチマークの scenario は採点の基準なので、採点する Job のほかは読めない。評価される formica の builder や PM が
        # 固定層を読む権限を持っていても、ここは読めない。
        Sid       = "OnlyTheScorerReadsBenchmarkScenarios"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.this["fixed"].arn}/benchmark/scenarios/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = [aws_iam_role.pod["evaluation_scorer"].arn, local.apply_role_arn] } }
      },
    ]
  })
}

# holdout は増える方向にしか動かない。消すことは誰にもできず、QA の書き込みは既に無いキーへの条件付き書き込みだけを許す。
# 読めるのは judge と評価の Job だけで、builder、planner、PM は読めない。
resource "aws_s3_bucket_policy" "holdout" {
  bucket = aws_s3_bucket.this["holdout"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      merge(local.deny_insecure, { Resource = [aws_s3_bucket.this["holdout"].arn, "${aws_s3_bucket.this["holdout"].arn}/*"] }),
      {
        Sid       = "NobodyDeletes"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:DeleteObject", "s3:DeleteObjectVersion"]
        Resource  = "${aws_s3_bucket.this["holdout"].arn}/*"
      },
      {
        Sid       = "WritesNeverOverwrite"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.this["holdout"].arn}/*"
        Condition = { Null = { "s3:if-none-match" = "true" } }
      },
      {
        # 評価の一回の holdout は、固定層のイメージの採点する Job だけが書く。本番の QA が先回りして採点の基準を仕込めないようにする。
        Sid       = "OnlyTheScorerWritesEvaluations"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.this["holdout"].arn}/evaluations/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.pod["evaluation_scorer"].arn } }
      },
      {
        Sid         = "OnlyJudgeAndEvaluationRead"
        Effect      = "Deny"
        Principal   = "*"
        Action      = "s3:GetObject"
        NotResource = "${aws_s3_bucket.this["holdout"].arn}/holdout/tasks/*/missing-probes/*"
        Condition   = { ArnNotEquals = { "aws:PrincipalArn" = [aws_iam_role.pod["judge"].arn, aws_iam_role.pod["evaluation_scorer"].arn, local.apply_role_arn] } }
      },
      {
        # QA が残した「どの probe でも確かめられない」振る舞いのメモは、QA も読める。rig に probe が増えたあと、QA がメモから
        # scenario を書き足す。builder、planner、PM は読めない。
        Sid       = "OnlyJudgeEvaluationAndQaReadMissingProbes"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.this["holdout"].arn}/holdout/tasks/*/missing-probes/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = [aws_iam_role.pod["judge"].arn, aws_iam_role.pod["evaluation_scorer"].arn, aws_iam_role.pod["qa"].arn, local.apply_role_arn] } }
      },
      {
        # 評価の一回の holdout には、採点する Job が固定層のベンチマークの scenario を写す。本番の judge にも読ませると、
        # 固定層では採点する Job のほかは読めないベンチマークの scenario が、ここから読めてしまう。
        Sid       = "OnlyTheScorerReadsEvaluations"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.this["holdout"].arn}/evaluations/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = [aws_iam_role.pod["evaluation_scorer"].arn, local.apply_role_arn] } }
      },
    ]
  })
}

# 呼び出しの記録は Bedrock だけが書き、採点する Job と apply role だけが読む。評価される候補は自分の使ったお金の記録に触れない。
# 記録には prompt の本文も入るので、読める役割を絞り、30 日で消す。
resource "aws_s3_bucket_policy" "usage" {
  bucket = aws_s3_bucket.this["usage"].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      merge(local.deny_insecure, { Resource = [aws_s3_bucket.this["usage"].arn, "${aws_s3_bucket.this["usage"].arn}/*"] }),
      {
        Sid       = "BedrockWritesInvocationLogs"
        Effect    = "Allow"
        Principal = { Service = "bedrock.amazonaws.com" }
        Action    = "s3:PutObject"
        Resource  = "${aws_s3_bucket.this["usage"].arn}/AWSLogs/${data.aws_caller_identity.current.account_id}/BedrockModelInvocationLogs/*"
        Condition = {
          StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
          ArnLike      = { "aws:SourceArn" = "arn:${data.aws_partition.current.partition}:bedrock:${var.region}:${data.aws_caller_identity.current.account_id}:*" }
        }
      },
      {
        Sid       = "OnlyBedrockWrites"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["s3:PutObject", "s3:DeleteObject"]
        Resource  = "${aws_s3_bucket.this["usage"].arn}/*"
        Condition = { StringNotEquals = { "aws:PrincipalServiceName" = "bedrock.amazonaws.com" } }
      },
      {
        Sid       = "OnlyTheScorerReads"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.this["usage"].arn}/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = [aws_iam_role.pod["evaluation_scorer"].arn, local.apply_role_arn] } }
      },
    ]
  })
}

resource "aws_s3_bucket_lifecycle_configuration" "usage" {
  bucket = aws_s3_bucket.this["usage"].id

  rule {
    id     = "expire-invocation-logs"
    status = "Enabled"
    filter {}
    expiration {
      days = 30
    }
    noncurrent_version_expiration {
      noncurrent_days = 1
    }
  }
}

# account と region の Bedrock の呼び出しを、上の置き場に記録させる。
resource "aws_bedrock_model_invocation_logging_configuration" "this" {
  logging_config {
    text_data_delivery_enabled      = true
    image_data_delivery_enabled     = false
    embedding_data_delivery_enabled = false
    video_data_delivery_enabled     = false

    s3_config {
      bucket_name = aws_s3_bucket.this["usage"].id
    }
  }

  depends_on = [aws_s3_bucket_policy.usage, aws_kms_key_policy.this]
}
