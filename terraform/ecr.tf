# formica のイメージの置き場。tag は書き換えられないようにして、rolling update が同じ名前の別のイメージを掴まないようにする。
# 製品ごとの sandbox のイメージは pools/<名前> に置き、deploy/instance.json の pools から使う。
resource "aws_ecr_repository" "this" {
  for_each             = toset(concat(["harness", "sandbox", "operator", "temporal-server"], [for pool in var.sandbox_pools : "pools/${pool}"]))
  name                 = "${var.name}/${each.value}"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = aws_kms_key.this.arn
  }
}

# 本番の Pod が動かすイメージは、人間の CD と固定層の apply role だけが置ける。ループの役割がイメージを置けると、
# Meta の PR や評価を通らないコードを、次の rolling update で本番に入れられる。
locals {
  image_writes = ["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:DeleteRepository", "ecr:BatchDeleteImage", "ecr:SetRepositoryPolicy"]
}

resource "aws_ecr_repository_policy" "this" {
  for_each   = aws_ecr_repository.this
  repository = each.value.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "OnlyHumansPush"
      Effect    = "Deny"
      Principal = "*"
      Action    = local.image_writes
      Condition = { ArnNotEquals = { "aws:PrincipalArn" = concat([aws_iam_role.fixed_layer_apply.arn], var.image_push_principals) } }
    }]
  })
}

# judge と QA と評価の採点のイメージは固定層に属する。書き込めるのは固定層の apply role だけ。
# 運用者が決めた commit の harness を、この置き場に evaluator として置く。
resource "aws_ecr_repository" "fixed" {
  for_each             = toset(["evaluator"])
  name                 = "${var.name}/fixed/${each.value}"
  image_tag_mutability = "IMMUTABLE"

  image_scanning_configuration {
    scan_on_push = true
  }

  encryption_configuration {
    encryption_type = "KMS"
    kms_key         = aws_kms_key.this.arn
  }
}

resource "aws_ecr_repository_policy" "fixed" {
  for_each   = aws_ecr_repository.fixed
  repository = each.value.name
  # イメージを書けるのは apply role だけ。置き場そのものの管理は、Terraform を流す人間にも残す。人間も締め出すと、ECR は二度と
  # policy を変えられなくなる設定として拒む。
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "OnlyTheApplyRolePushes"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:BatchDeleteImage"]
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = aws_iam_role.fixed_layer_apply.arn } }
      },
      {
        Sid       = "OnlyHumansManageTheRepository"
        Effect    = "Deny"
        Principal = "*"
        Action    = ["ecr:DeleteRepository", "ecr:SetRepositoryPolicy"]
        Condition = { ArnNotEquals = { "aws:PrincipalArn" = concat([aws_iam_role.fixed_layer_apply.arn], var.image_push_principals) } }
      },
    ]
  })
}
