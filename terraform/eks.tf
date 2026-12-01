# EKS の cluster。API の endpoint は private にして、インターネットからは届かないようにする。
resource "aws_iam_role" "cluster" {
  name = "${var.name}-eks-cluster"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "eks.amazonaws.com" }, Action = ["sts:AssumeRole", "sts:TagSession"] }]
  })
}

# EKS Auto Mode が node、block storage、load balancer、network を受け持つための権限も cluster の role に持たせる。
resource "aws_iam_role_policy_attachment" "cluster" {
  for_each   = toset(["AmazonEKSClusterPolicy", "AmazonEKSComputePolicy", "AmazonEKSBlockStoragePolicy", "AmazonEKSLoadBalancingPolicy", "AmazonEKSNetworkingPolicy"])
  role       = aws_iam_role.cluster.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/${each.value}"
}

resource "aws_eks_cluster" "this" {
  name     = var.name
  version  = var.kubernetes_version
  role_arn = aws_iam_role.cluster.arn

  access_config {
    authentication_mode = "API"
  }

  vpc_config {
    subnet_ids              = aws_subnet.private[*].id
    endpoint_private_access = true
    endpoint_public_access  = false
  }

  encryption_config {
    resources = ["secrets"]
    provider {
      key_arn = aws_kms_key.this.arn
    }
  }

  enabled_cluster_log_types = ["api", "audit", "authenticator"]

  # node はすべて EKS Auto Mode (Karpenter) が出す。組み込みの system と general-purpose の NodePool を使い、仕事が無ければ node を
  # 手放す。VPC CNI、kube-proxy、CoreDNS、EBS CSI、Pod Identity の agent も Auto Mode が node と一緒に受け持つ。Nitro Sandbox の
  # RuntimeClass も Auto Mode にあり、runtimeClassName: isolated-sandbox の Pod には、Nitro Sandbox を動かせる node を出す。
  compute_config {
    enabled       = true
    node_pools    = ["general-purpose", "system"]
    node_role_arn = aws_iam_role.auto_node.arn
  }

  kubernetes_network_config {
    elastic_load_balancing {
      enabled = true
    }
  }

  storage_config {
    block_storage {
      enabled = true
    }
  }

  depends_on = [aws_iam_role_policy_attachment.cluster, aws_iam_role_policy_attachment.auto_node]
}

resource "aws_eks_access_entry" "admin" {
  for_each      = toset(var.cluster_admin_principals)
  cluster_name  = aws_eks_cluster.this.name
  principal_arn = each.value
}

resource "aws_eks_access_policy_association" "admin" {
  for_each      = toset(var.cluster_admin_principals)
  cluster_name  = aws_eks_cluster.this.name
  principal_arn = each.value
  policy_arn    = "arn:${data.aws_partition.current.partition}:eks::aws:cluster-access-policy/AmazonEKSClusterAdminPolicy"

  access_scope {
    type = "cluster"
  }

  depends_on = [aws_eks_access_entry.admin]
}

# Auto Mode の node の role。managed node group の node の role とは分ける。EKS は Auto Mode の node の role に EC2 の access entry を作るが、
# node group の role には EC2_LINUX の access entry が残っていて、Auto Mode に渡せない。
resource "aws_iam_role" "auto_node" {
  name = "${var.name}-eks-auto-node"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = ["sts:AssumeRole", "sts:TagSession"] }]
  })
}

# Auto Mode の node の role には、cluster に入ってイメージを pull するのに要る最小の権限だけを持たせる。ENI は Auto Mode が cluster の
# role で作り替えるので、node の role は持たない。Nitro Sandbox の guest で答える IMDS は node の role を返さないが、node の IMDS に
# 届く道が見つかっても、node の role から取れる権限で VPC の network を作り替えられないようにしておく。
resource "aws_iam_role_policy_attachment" "auto_node" {
  for_each   = toset(["AmazonEKSWorkerNodeMinimalPolicy", "AmazonEC2ContainerRegistryPullOnly"])
  role       = aws_iam_role.auto_node.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/${each.value}"
}
