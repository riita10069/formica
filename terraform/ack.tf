# EKS Capabilities の ACK。動的に作る AWS のリソースは、Kubernetes のリソースとして ACK の controller に作らせる。
# controller は AWS の管理する環境で動き、cluster に node も Pod も要らない。ACK のリソースの YAML は、ほかの Kubernetes の
# リソースと同じく kubectl で apply し、Terraform では扱わない。
#
# formica が動的に作るのは、Agent ごとの ServiceAccount と、役割の IAM role の Pod Identity の関連付け。role と権限は最小にして
# Terraform で作り、ACK には関連付けの操作と、formica の役割の role を渡すことだけを許す。ACK で新しい IAM role や権限は作れない。
data "aws_iam_policy_document" "ack_capability_trust" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "Service"
      identifiers = ["capabilities.eks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "ack_capability" {
  name               = "${var.name}-ack-capability"
  assume_role_policy = data.aws_iam_policy_document.ack_capability_trust.json
}

resource "aws_iam_role_policy" "ack_capability" {
  role = aws_iam_role.ack_capability.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect = "Allow"
        Action = [
          "eks:CreatePodIdentityAssociation", "eks:DescribePodIdentityAssociation", "eks:UpdatePodIdentityAssociation",
          "eks:DeletePodIdentityAssociation", "eks:ListPodIdentityAssociations", "eks:TagResource", "eks:UntagResource",
        ]
        Resource = [
          aws_eks_cluster.this.arn,
          "arn:${data.aws_partition.current.partition}:eks:${var.region}:${data.aws_caller_identity.current.account_id}:podidentityassociation/${aws_eks_cluster.this.name}/*",
        ]
      },
      {
        # 関連付けに渡せるのは、formica の Agent の役割の role だけ。
        Effect   = "Allow"
        Action   = ["iam:PassRole", "iam:GetRole"]
        Resource = [for role in local.agent_roles : aws_iam_role.pod[role].arn]
      },
    ]
  })
}

resource "aws_eks_capability" "ack" {
  cluster_name              = aws_eks_cluster.this.name
  capability_name           = "ack"
  type                      = "ACK"
  role_arn                  = aws_iam_role.ack_capability.arn
  delete_propagation_policy = "RETAIN"

  depends_on = [aws_iam_role_policy.ack_capability]
}
