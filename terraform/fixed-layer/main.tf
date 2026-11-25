# 固定層を S3 に置く root module。instance のリポジトリの .formica を、どのループも引き受けられない apply role で書き込む。
# instance の CI が検証を通したあとで、人間の承認を経て apply する。harness は固定層の bucket から読むだけで、書けない。
# 検証は CI が先に済ませる (fixed-layer/templates/instance/.github/workflows/fixed-layer.yml)。ここでは置くだけ。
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
  description = "固定層のディレクトリ。instance のリポジトリでは .formica。rules.json は CI が rules.cue から書き出しておく。"
  type        = string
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
  all     = fileset(var.source_dir, "**")
  skip    = toset(flatten([for pattern in local.skipped : tolist(fileset(var.source_dir, pattern))]))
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
