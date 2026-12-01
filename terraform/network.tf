# formica の VPC。node と Aurora は private subnet に置き、AWS の API には VPC endpoint で届く。
# インターネットへ出るのは package registry の proxy が使う NAT gateway だけで、外から VPC に入る口は作らない。

data "aws_availability_zones" "available" {
  state = "available"
}

locals {
  azs = slice(data.aws_availability_zones.available.names, 0, 3)
}

resource "aws_vpc" "this" {
  cidr_block           = var.vpc_cidr
  enable_dns_hostnames = true
  enable_dns_support   = true

  tags = { Name = var.name }
}

resource "aws_subnet" "private" {
  count             = length(local.azs)
  vpc_id            = aws_vpc.this.id
  availability_zone = local.azs[count.index]
  cidr_block        = cidrsubnet(var.vpc_cidr, 4, count.index)

  tags = {
    Name                              = "${var.name}-private-${local.azs[count.index]}"
    "kubernetes.io/role/internal-elb" = "1"
  }
}

resource "aws_subnet" "public" {
  count                   = 1
  vpc_id                  = aws_vpc.this.id
  availability_zone       = local.azs[0]
  cidr_block              = cidrsubnet(var.vpc_cidr, 8, 240)
  map_public_ip_on_launch = false

  tags = { Name = "${var.name}-nat" }
}

resource "aws_internet_gateway" "this" {
  vpc_id = aws_vpc.this.id
  tags   = { Name = var.name }
}

resource "aws_eip" "nat" {
  domain = "vpc"
  tags   = { Name = "${var.name}-nat" }
}

# コストを抑えるため NAT gateway は一つにする。落ちても止まるのは sandbox の package の取得だけで、harness は VPC endpoint で動き続ける。
resource "aws_nat_gateway" "this" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public[0].id
  tags          = { Name = var.name }

  depends_on = [aws_internet_gateway.this]
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.this.id

  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.this.id
  }

  tags = { Name = "${var.name}-public" }
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public[0].id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.this.id

  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.this.id
  }

  tags = { Name = "${var.name}-private" }
}

resource "aws_route_table_association" "private" {
  count          = length(aws_subnet.private)
  subnet_id      = aws_subnet.private[count.index].id
  route_table_id = aws_route_table.private.id
}

resource "aws_security_group" "endpoints" {
  name        = "${var.name}-endpoints"
  description = "AWS API endpoints reachable only from inside the VPC"
  vpc_id      = aws_vpc.this.id

  ingress {
    description = "HTTPS from the VPC"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = [var.vpc_cidr]
  }

  tags = { Name = "${var.name}-endpoints" }
}

locals {
  interface_endpoints = ["bedrock-runtime", "bedrock-agentcore", "events", "sqs", "secretsmanager", "sts", "ecr.api", "ecr.dkr", "eks", "eks-auth", "logs", "kms"]

  # 置き場や queue のように、別の account のものを名指せる service の endpoint は、この account のものにだけ通す。
  # Pod の中のコードが持ち込んだ別の account の認証情報で、VPC の中から外の bucket や queue にデータを書き出せないようにする。
  own_account_endpoints = toset(["events", "sqs", "secretsmanager", "logs", "kms"])
  # ECR は AWS の account の add-on のイメージも pull するので、ほかの account には pull だけを許し、push はこの account の
  # 置き場にだけ通す。Bedrock と STS は、この account の principal の呼び出しだけに通す。持ち込んだ別の account の認証情報で、
  # 他人の置き場に push したり、他人の account でモデルを呼んで中身を渡したりできないようにする。EKS は cluster の API で、
  # 中身を書き出す先にならないので絞らない。
  ecr_endpoint_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "AnythingInThisAccount"
        Effect    = "Allow"
        Principal = "*"
        Action    = "*"
        Resource  = "*"
        Condition = { StringEquals = { "aws:ResourceAccount" = data.aws_caller_identity.current.account_id } }
      },
      {
        Sid       = "PullFromAnywhere"
        Effect    = "Allow"
        Principal = "*"
        Action    = ["ecr:GetAuthorizationToken", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer", "ecr:BatchCheckLayerAvailability"]
        Resource  = "*"
      },
    ]
  })
  own_principal_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "OnlyThisAccountsPrincipals"
      Effect    = "Allow"
      Principal = "*"
      Action    = "*"
      Resource  = "*"
      Condition = { StringEquals = { "aws:PrincipalAccount" = data.aws_caller_identity.current.account_id } }
    }]
  })
  endpoint_policies = merge(
    { for name in local.own_account_endpoints : name => local.own_account_policy },
    { "ecr.api" = local.ecr_endpoint_policy, "ecr.dkr" = local.ecr_endpoint_policy, "bedrock-runtime" = local.own_principal_policy, "bedrock-agentcore" = local.own_principal_policy, "sts" = local.own_principal_policy },
  )
  own_account_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "OnlyThisAccount"
      Effect    = "Allow"
      Principal = "*"
      Action    = "*"
      Resource  = "*"
      Condition = { StringEquals = { "aws:ResourceAccount" = data.aws_caller_identity.current.account_id } }
    }]
  })
  # S3 は、この account の bucket と、ECR がイメージの層を置く AWS の bucket だけに通す。
  s3_endpoint_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "OnlyThisAccount"
        Effect    = "Allow"
        Principal = "*"
        Action    = "*"
        Resource  = "*"
        Condition = { StringEquals = { "aws:ResourceAccount" = data.aws_caller_identity.current.account_id } }
      },
      {
        Sid       = "EcrImageLayers"
        Effect    = "Allow"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "arn:${data.aws_partition.current.partition}:s3:::prod-${var.region}-starport-layer-bucket/*"
      },
      # registry.k8s.io はイメージの層を AWS の S3 の bucket から渡す。Agent Sandbox の controller のような cluster の部品を引くため、
      # その bucket の読み取りだけを通す。
      {
        Sid       = "KubernetesRegistryLayers"
        Effect    = "Allow"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "arn:${data.aws_partition.current.partition}:s3:::prod-registry-k8s-io-${var.region}/*"
      },
    ]
  })
}

resource "aws_vpc_endpoint" "interface" {
  for_each            = toset(local.interface_endpoints)
  vpc_id              = aws_vpc.this.id
  service_name        = "com.amazonaws.${var.region}.${each.value}"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.private[*].id
  security_group_ids  = [aws_security_group.endpoints.id]
  private_dns_enabled = true
  policy              = lookup(local.endpoint_policies, each.value, null)

  tags = { Name = "${var.name}-${each.value}" }
}

# S3 にも interface endpoint を置き、private DNS で VPC の中の IP に向ける。評価の namespace は NetworkPolicy で VPC の中にしか
# 出られないので、gateway endpoint の公開の IP では S3 に届かない。
resource "aws_vpc_endpoint" "s3_interface" {
  vpc_id              = aws_vpc.this.id
  service_name        = "com.amazonaws.${var.region}.s3"
  vpc_endpoint_type   = "Interface"
  subnet_ids          = aws_subnet.private[*].id
  security_group_ids  = [aws_security_group.endpoints.id]
  private_dns_enabled = true
  policy              = local.s3_endpoint_policy

  dns_options {
    private_dns_only_for_inbound_resolver_endpoint = false
  }

  depends_on = [aws_vpc_endpoint.s3]

  tags = { Name = "${var.name}-s3-interface" }
}

resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.this.id
  service_name      = "com.amazonaws.${var.region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
  policy            = local.s3_endpoint_policy

  tags = { Name = "${var.name}-s3" }
}

# VPC の DNS の resolver が答える名前を、決めた名前だけにする。sandbox は DNS には出られるので、名前の問い合わせに
# データを載せて外の DNS サーバーへ書き出せる。cluster の中の名前は CoreDNS が答えるので、ここに届くのは外の名前だけ。
resource "aws_route53_resolver_firewall_domain_list" "allowed" {
  name    = "${var.name}-allowed"
  domains = var.allowed_domains
}

resource "aws_route53_resolver_firewall_domain_list" "everything" {
  name    = "${var.name}-everything"
  domains = ["*."]
}

resource "aws_route53_resolver_firewall_rule_group" "this" {
  name = "${var.name}-dns"
}

resource "aws_route53_resolver_firewall_rule" "allow" {
  name   = "allow-known-names"
  action = "ALLOW"
  # 許した名前が CNAME で転送する先は信頼する。registry.k8s.io の転送先の docker.pkg.dev は googleusercontent.com に、ECR の層は
  # 別の名前に転送する。問い合わせに載せられるのは最初に引く名前なので、データを書き出せる名前は許した名前のまま絞れる。
  firewall_domain_redirection_action = "TRUST_REDIRECTION_DOMAIN"
  firewall_domain_list_id            = aws_route53_resolver_firewall_domain_list.allowed.id
  firewall_rule_group_id             = aws_route53_resolver_firewall_rule_group.this.id
  priority                           = 100
}

resource "aws_route53_resolver_firewall_rule" "block" {
  name                    = "block-everything-else"
  action                  = "BLOCK"
  block_response          = "NXDOMAIN"
  firewall_domain_list_id = aws_route53_resolver_firewall_domain_list.everything.id
  firewall_rule_group_id  = aws_route53_resolver_firewall_rule_group.this.id
  priority                = 200
}

resource "aws_route53_resolver_firewall_rule_group_association" "this" {
  name                   = "${var.name}-dns"
  firewall_rule_group_id = aws_route53_resolver_firewall_rule_group.this.id
  vpc_id                 = aws_vpc.this.id
  priority               = 101
}

# VPC の通信と DNS の問い合わせの記録。NetworkPolicy と DNS Firewall は通すか断るかを決めるだけで、何がどこへ出ようとしたかは
# 残さない。sandbox や proxy から外へ書き出そうとした跡を、あとから追えるようにする。どちらも CloudWatch Logs に置き、formica の
# 鍵で暗号化し、決めた日数で消す。
resource "aws_cloudwatch_log_group" "flow" {
  name              = "/${var.name}/network/flow"
  retention_in_days = var.traffic_log_retention_days
  kms_key_id        = aws_kms_key.this.arn
}

resource "aws_cloudwatch_log_group" "dns_queries" {
  name              = "/${var.name}/network/dns-queries"
  retention_in_days = var.traffic_log_retention_days
  kms_key_id        = aws_kms_key.this.arn
}

# Flow Logs のサービスが、この log group にだけ書ける role。ほかの account の flow log の配信に使い回されないよう、この account
# の flow log に絞る。
resource "aws_iam_role" "flow_logs" {
  name = "${var.name}-flow-logs"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "vpc-flow-logs.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
        ArnLike      = { "aws:SourceArn" = "arn:${data.aws_partition.current.partition}:ec2:${var.region}:${data.aws_caller_identity.current.account_id}:vpc-flow-log/*" }
      }
    }]
  })
}

resource "aws_iam_role_policy" "flow_logs" {
  role = aws_iam_role.flow_logs.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents", "logs:DescribeLogStreams"], Resource = "${aws_cloudwatch_log_group.flow.arn}:*" },
      # 配信の前に log group があるかを確かめる。この操作は log group を選べず、Resource は * しか取れない。
      { Effect = "Allow", Action = "logs:DescribeLogGroups", Resource = "*" },
    ]
  })
}

# 断った通信も通した通信も残す。断った通信だけでは、NetworkPolicy や squid を抜けて出ていった通信が見えない。集める間隔は
# 最短の 1 分にし、出ていった時刻を細かく追えるようにする。
resource "aws_flow_log" "vpc" {
  vpc_id                   = aws_vpc.this.id
  traffic_type             = "ALL"
  log_destination_type     = "cloud-watch-logs"
  log_destination          = aws_cloudwatch_log_group.flow.arn
  iam_role_arn             = aws_iam_role.flow_logs.arn
  max_aggregation_interval = 60

  tags = { Name = var.name }
}

# VPC の resolver に届いた問い合わせを残す。DNS Firewall が断った名前も答えた名前も、問い合わせた ENI と一緒に残るので、名前に
# 載せてデータを書き出そうとした跡を追える。cluster の中の名前は CoreDNS が答えるので、ここに残るのは外の名前だけ。
resource "aws_route53_resolver_query_log_config" "this" {
  name            = "${var.name}-dns-queries"
  destination_arn = aws_cloudwatch_log_group.dns_queries.arn
}

resource "aws_route53_resolver_query_log_config_association" "this" {
  resolver_query_log_config_id = aws_route53_resolver_query_log_config.this.id
  resource_id                  = aws_vpc.this.id
}
