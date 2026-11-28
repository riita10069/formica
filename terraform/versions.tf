terraform {
  required_version = ">= 1.10.0"

  # state は bootstrap で作った S3 の bucket に置き、S3 の条件付きの書き込みで lock する。bucket と key は backend の設定のファイルで
  # 渡す (terraform init -backend-config=...)。検査では -backend=false で init するので、ここには書かない。
  backend "s3" {}

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.74"
    }
  }
}
