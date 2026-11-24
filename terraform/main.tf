# formica の基盤。EKS、Aurora PostgreSQL、S3、EventBridge と SQS、Secrets Manager、KMS、IAM を作る。
# どれも formica のインターフェースの裏に置くか、EKS を動かす基盤そのもので、アプリのコードは製品固有の API に縛られない。
# このディレクトリの apply は固定層の apply role の外で行う基盤の変更で、ループからは触れない。
provider "aws" {
  region = var.region

  default_tags {
    tags = {
      "app.kubernetes.io/part-of" = "formica"
      "formica.dev/instance"      = var.name
    }
  }
}
