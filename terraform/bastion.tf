# 人間が手元から kubectl を使うための踏み台。EKS の API は private の endpoint だけに置くので、外からは届かない。踏み台は private
# subnet に置き、受け付けの口も公開の IP も持たず、Session Manager の port forwarding で EKS の API までの TCP だけを通す。
# 踏み台は Kubernetes の権限を持たず、kubectl の認証は手元の IAM の principal のまま行う。既定では作らない。
data "aws_ssm_parameter" "al2023_arm64" {
  count = var.enable_operator_bastion ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

resource "aws_iam_role" "bastion" {
  count = var.enable_operator_bastion ? 1 : 0
  name  = "${var.name}-bastion"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Action = "sts:AssumeRole", Principal = { Service = "ec2.amazonaws.com" } }]
  })
}

resource "aws_iam_role_policy_attachment" "bastion_ssm" {
  count      = var.enable_operator_bastion ? 1 : 0
  role       = aws_iam_role.bastion[0].name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_instance_profile" "bastion" {
  count = var.enable_operator_bastion ? 1 : 0
  name  = "${var.name}-bastion"
  role  = aws_iam_role.bastion[0].name
}

resource "aws_security_group" "bastion" {
  count       = var.enable_operator_bastion ? 1 : 0
  name        = "${var.name}-bastion"
  description = "Session Manager bastion with no inbound rules"
  vpc_id      = aws_vpc.this.id

  egress {
    description = "Session Manager and the EKS API over TLS"
    from_port   = 443
    to_port     = 443
    protocol    = "tcp"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_vpc_security_group_ingress_rule" "eks_from_bastion" {
  count                        = var.enable_operator_bastion ? 1 : 0
  description                  = "The EKS API from the Session Manager bastion"
  security_group_id            = aws_eks_cluster.this.vpc_config[0].cluster_security_group_id
  referenced_security_group_id = aws_security_group.bastion[0].id
  from_port                    = 443
  to_port                      = 443
  ip_protocol                  = "tcp"
}

resource "aws_instance" "bastion" {
  count                       = var.enable_operator_bastion ? 1 : 0
  ami                         = data.aws_ssm_parameter.al2023_arm64[0].value
  instance_type               = "t4g.nano"
  subnet_id                   = aws_subnet.private[0].id
  vpc_security_group_ids      = [aws_security_group.bastion[0].id]
  iam_instance_profile        = aws_iam_instance_profile.bastion[0].name
  associate_public_ip_address = false

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    encrypted   = true
    volume_size = 8
  }

  tags       = { Name = "${var.name}-bastion" }
  depends_on = [aws_route_table_association.private]

  lifecycle {
    # Isengard のアカウントでは、パッチを当てる仕組みが Patch Group の tag を足す。消すとパッチが当たらず、OS のパッチの finding が
    # SLA を過ぎて ticket になるので、Terraform はこの tag に触らない。
    ignore_changes = [ami, tags["Patch Group"], tags_all["Patch Group"]]
  }
}
