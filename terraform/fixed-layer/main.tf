# 固定層を S3 に置く root module。どのループも引き受けられない apply role で書き込む。harness は固定層の bucket から読むだけで、書けない。
# 二つの場所から使う。固定層を持つ製品のリポジトリの .formica は、その CI が検証を通したあとで、人間の承認を経て置く
# (fixed-layer/templates/product/.github/workflows/formica-fixed-layer.yml)。採点に使うベンチマークの case と scenario は、builder に
# 読ませないので製品のリポジトリには置かず、運用者の手元の instance のディレクトリから運用者が置く。二つは include と exclude で
# 置く key を分け、互いの key に触れない。
terraform {
  required_version = ">= 1.10.0"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74"
    }
  }

  backend "s3" {}
}

variable "region" {
  description = "固定層の bucket のリージョン。"
  type        = string
  default     = "ap-northeast-1"
}

variable "source_dir" {
  description = "固定層のディレクトリ。製品のリポジトリでは .formica、運用者の手元ではベンチマークを持つ instance のディレクトリ。rules.json は CI が rules.cue から書き出しておく。"
  type        = string
}

variable "include" {
  description = "置く file の pattern。運用者の手元からは benchmark/** だけを置く。"
  type        = list(string)
  default     = ["**"]
}

variable "exclude" {
  description = "置かない file の pattern。製品のリポジトリからは benchmark/** を置かない。採点の scenario を製品のリポジトリに書いても、固定層に入らない。"
  type        = list(string)
  default     = []
}

variable "fixed_bucket" {
  description = "固定層の bucket。formica の Terraform の buckets.fixed の出力。"
  type        = string
}

variable "apply_role_arn" {
  description = "固定層に書き込める唯一の role。formica の Terraform の fixed_layer_apply_role の出力。"
  type        = string
}

provider "aws" {
  region = var.region
  assume_role {
    role_arn     = var.apply_role_arn
    session_name = "formica-fixed-layer-apply"
  }
}

locals {
  # 置かないもの。人間が書く元の rules.cue、Rego の試験、prompt の評価、表示の道具、GitHub の ruleset は harness が読まない。
  skipped = ["rules.cue", "**/*_test.rego", "promptfoo/**", "inspect/**", "rulesets/**", "**/__pycache__/**", "**/.DS_Store"]
  all     = toset(flatten([for pattern in var.include : tolist(fileset(var.source_dir, pattern))]))
  skip    = toset(flatten([for pattern in concat(local.skipped, var.exclude) : tolist(fileset(var.source_dir, pattern))]))
  files   = setsubtract(local.all, local.skip)
  types   = { md = "text/markdown", json = "application/json", cedar = "text/plain", rego = "text/plain", feature = "text/plain", js = "text/javascript" }
}

resource "aws_s3_object" "fixed" {
  for_each     = local.files
  bucket       = var.fixed_bucket
  key          = each.value
  source       = "${var.source_dir}/${each.value}"
  source_hash  = filemd5("${var.source_dir}/${each.value}")
  content_type = lookup(local.types, element(split(".", each.value), length(split(".", each.value)) - 1), "application/octet-stream")
}

output "keys" {
  description = "固定層に置いた key。"
  value       = sort(tolist(local.files))
}
