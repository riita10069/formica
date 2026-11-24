# formica の S3。どれもインターネットには出さず、TLS でしか読み書きさせない。
# objects はイベントの本文、git bundle、plan、spec、評価の結果、決定ログ。fixed は固定層。holdout は QA の scenario。
locals {
  buckets = {
    objects = "${var.name}-objects-${data.aws_caller_identity.current.account_id}"
    fixed   = "${var.name}-fixed-${data.aws_caller_identity.current.account_id}"
    holdout = "${var.name}-holdout-${data.aws_caller_identity.current.account_id}"
  }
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
        Sid       = "OnlyJudgeAndEvaluationRead"
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.this["holdout"].arn}/*"
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = [aws_iam_role.pod["judge"].arn, aws_iam_role.pod["evaluation_scorer"].arn, local.apply_role_arn] } }
      },
    ]
  })
}
