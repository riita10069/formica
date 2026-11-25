variable "name" {
  description = "formica の instance の名前。リソースの名前の先頭に付く。"
  type        = string
  default     = "formica"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,20}$", var.name))
    error_message = "name must be lowercase letters, digits and hyphens."
  }
}

variable "region" {
  description = "formica を置く AWS のリージョン。"
  type        = string
  default     = "ap-northeast-1"
}

variable "vpc_cidr" {
  description = "formica の VPC の CIDR。"
  type        = string
  default     = "10.40.0.0/16"
}

variable "kubernetes_version" {
  description = "EKS の Kubernetes の版。Nitro Sandbox には 1.36 以上が要る。"
  type        = string
  default     = "1.36"

  validation {
    condition     = tonumber(split(".", var.kubernetes_version)[1]) >= 36
    error_message = "Nitro Sandbox needs Kubernetes 1.36 or later."
  }
}

variable "system_instance_types" {
  description = "harness と operator を動かす node の instance type。"
  type        = list(string)
  default     = ["m7i.large"]
}

variable "sandbox_instance_types" {
  description = "重い sandbox を動かす node の instance type。Nitro Sandbox に対応したものに限る。"
  type        = list(string)
  default     = ["m8i.2xlarge"]
}

variable "sandbox_max_nodes" {
  description = "重い sandbox の node の上限。使わないときは 0 まで縮める。"
  type        = number
  default     = 10
}

variable "aurora_max_capacity" {
  description = "Aurora Serverless v2 の上限の ACU。"
  type        = number
  default     = 8
}

variable "enable_public_webhooks" {
  description = "本物の GitHub と Sentry の webhook を受ける、インターネットに公開した HTTPS の口を作るか。既定では作らない。"
  type        = bool
  default     = false
}

variable "webhook_lambda_zip" {
  description = "公開の webhook の Lambda のコードの zip。node tools/lambda/build.mjs が作る webhook-lambda.zip を渡す。enable_public_webhooks が true のときだけ使う。"
  type        = string
  default     = ""
}

variable "fixed_layer_apply_principals" {
  description = "固定層の apply role を assume できる principal の ARN。人間が使う CI の role だけを書き、ループの role は書かない。"
  type        = list(string)
  default     = []
}

variable "allowed_domains" {
  description = "VPC の DNS の resolver が答えてよい名前。AWS の API、registry の proxy が使う package registry、cluster の部品のイメージの置き場、node の名前。本物の外部サービスにつなぐときは、その名前を足す。"
  type        = list(string)
  default = [
    "amazonaws.com.", "*.amazonaws.com.", "*.compute.internal.", "*.ec2.internal.",
    # EKS Pod Identity の認証 (eks-auth.<region>.api.aws) のように、新しい AWS の API は api.aws の名前を使う。
    "api.aws.", "*.api.aws.",
    "registry.npmjs.org.", "pypi.org.", "*.pypi.org.", "files.pythonhosted.org.",
    "proxy.golang.org.", "sum.golang.org.", "crates.io.", "static.crates.io.", "index.crates.io.",
    # cluster の部品のイメージの置き場。node が pull するので、ここで止めると cluster が立たない。
    "registry.k8s.io.", "*.pkg.dev.", "ghcr.io.", "pkg-containers.githubusercontent.com.", "quay.io.", "*.quay.io.",
    "docker.io.", "registry-1.docker.io.", "auth.docker.io.", "production.cloudflare.docker.com.", "production.cloudfront.docker.com.",
  ]
}

variable "image_push_principals" {
  description = "harness、sandbox、operator のイメージを push できる principal の ARN。人間が使う CD の role だけを書き、ループの role は書かない。"
  type        = list(string)
  default     = []
}

variable "cluster_admin_principals" {
  description = "EKS の cluster に管理者として入れる IAM principal の ARN。"
  type        = list(string)
  default     = []
}

variable "enable_operator_bastion" {
  description = "Session Manager で EKS の private の API に届く踏み台を作るか。"
  type        = bool
  default     = false
}
