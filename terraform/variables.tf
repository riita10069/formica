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

variable "allowed_models" {
  description = "役割が呼べる Bedrock の inference profile の ID。deploy/agents/agents.yaml の model と smallModel に書いた ID をすべて並べる。Agent の YAML でモデルを替えるときは、ここにも足して apply してから YAML を替える。"
  type        = list(string)
  default     = ["global.anthropic.claude-opus-5-5", "global.anthropic.claude-haiku-5-5"]

  validation {
    condition     = length(var.allowed_models) > 0 && alltrue([for id in var.allowed_models : can(regex("^[a-z0-9-]+\\.[a-z0-9-]+\\.[A-Za-z0-9.:-]+$", id))])
    error_message = "allowed_models must list inference profile IDs such as global.anthropic.claude-opus-5-5."
  }
}

variable "bedrock_model_regions" {
  description = "地域の inference profile (us. や jp. で始まるもの) が送り先にするリージョン。formica を置いたリージョンはいつも含む。global. の profile は、Bedrock が世界の商用リージョンのどこに送るかを決めるので、ここでは絞れない。global. の profile を使わないなら、allowed_models から外す。"
  type        = list(string)
  default     = []

  validation {
    condition     = alltrue([for r in var.bedrock_model_regions : can(regex("^[a-z]{2}(-[a-z]+)+-[0-9]$", r))])
    error_message = "bedrock_model_regions must be AWS region names such as ap-northeast-3."
  }
}

variable "traffic_log_retention_days" {
  description = "VPC Flow Logs と Route53 Resolver の問い合わせの記録を CloudWatch Logs に残す日数。"
  type        = number
  default     = 90

  validation {
    condition     = contains([1, 3, 5, 7, 14, 30, 60, 90, 120, 150, 180, 365, 400, 545, 731, 1096, 1827, 2192, 2557, 2922, 3288, 3653], var.traffic_log_retention_days)
    error_message = "traffic_log_retention_days must be one of the retention periods CloudWatch Logs accepts."
  }
}

variable "allowed_domains" {
  description = "VPC の DNS の resolver が答えてよい名前。AWS の API、registry の proxy が使う package registry、cluster の部品のイメージの置き場、node の名前。本物の外部サービスにつなぐときは、その名前を足す。"
  type        = list(string)
  default = [
    "amazonaws.com.", "*.amazonaws.com.", "*.compute.internal.", "*.ec2.internal.",
    # EKS Pod Identity の認証 (eks-auth.<region>.api.aws) のように、新しい AWS の API は api.aws の名前を使う。
    "api.aws.", "*.api.aws.",
    "registry.npmjs.org.", "pypi.org.", "*.pypi.org.", "files.pythonhosted.org.",
    "proxy.golang.org.", "sum.golang.org.", "storage.googleapis.com.", "crates.io.", "static.crates.io.", "index.crates.io.",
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

variable "sandbox_pools" {
  description = "製品ごとの sandbox のイメージの置き場の名前。<name>/pools/<名前> の ECR を作り、instance の pools に書く。"
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for pool in var.sandbox_pools : can(regex("^[a-z][a-z0-9-]{0,40}$", pool)) && pool != "node"])
    error_message = "sandbox_pools must be lowercase names other than node."
  }
}

variable "fixed_layer_repos" {
  description = "固定層を .formica に持つ製品のリポジトリ。その CI が GitHub の OIDC で固定層の apply role を引き受けられる。GitHub の OIDC の sub の書き方に合わせ、owner/repo か、immutable な subject を使うリポジトリなら owner@<owner の ID>/repo@<repo の ID> と書く。"
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for repo in var.fixed_layer_repos : can(regex("^[A-Za-z0-9-]+(@[0-9]+)?/[A-Za-z0-9._-]+(@[0-9]+)?$", repo))])
    error_message = "fixed_layer_repos must be owner/repo, or owner@id/repo@id for a repository with immutable OIDC subjects."
  }
}

variable "observed_log_groups" {
  description = "triage が障害を調べるとき Logs Insights で読んでよい CloudWatch Logs の log group の名前。固定層の rules の incidents.logGroups にも同じものを書く。空なら Logs Insights は読めない。"
  type        = list(string)
  default     = []
  validation {
    condition     = alltrue([for g in var.observed_log_groups : can(regex("^[A-Za-z0-9_./#-]{1,512}$", g)) && !strcontains(g, "*")])
    error_message = "observed_log_groups には log group の名前をそのまま書き、* は使わない。"
  }
}
