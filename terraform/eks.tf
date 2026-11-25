# EKS の cluster。API の endpoint は private にして、インターネットからは届かないようにする。
resource "aws_iam_role" "cluster" {
  name = "${var.name}-eks-cluster"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "eks.amazonaws.com" }, Action = ["sts:AssumeRole", "sts:TagSession"] }]
  })
}

resource "aws_iam_role_policy_attachment" "cluster" {
  for_each   = toset(["AmazonEKSClusterPolicy"])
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

  depends_on = [aws_iam_role_policy_attachment.cluster]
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

resource "aws_iam_role" "node" {
  name = "${var.name}-eks-node"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

# node の role には、cluster に入ってイメージを pull するのに要る権限だけを持たせる。ENI を作り替える CNI の権限は、
# aws-node の Pod Identity に分ける。Nitro Sandbox の guest は IMDS に届くことがあるので、sandbox の node の role から
# 取れる権限で VPC の network を作り替えられないようにする。
resource "aws_iam_role_policy_attachment" "node" {
  for_each   = toset(["AmazonEKSWorkerNodePolicy", "AmazonEC2ContainerRegistryPullOnly"])
  role       = aws_iam_role.node.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/${each.value}"
}

resource "aws_iam_role" "vpc_cni" {
  name               = "${var.name}-vpc-cni"
  assume_role_policy = data.aws_iam_policy_document.pod_identity.json
}

resource "aws_iam_role_policy_attachment" "vpc_cni" {
  role       = aws_iam_role.vpc_cni.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AmazonEKS_CNI_Policy"
}

# harness、operator、mock を動かす node。
resource "aws_eks_node_group" "system" {
  cluster_name    = aws_eks_cluster.this.name
  node_group_name = "system"
  node_role_arn   = aws_iam_role.node.arn
  subnet_ids      = aws_subnet.private[*].id
  instance_types  = var.system_instance_types
  ami_type        = "AL2023_x86_64_STANDARD"

  launch_template {
    id      = aws_launch_template.node["system"].id
    version = aws_launch_template.node["system"].latest_version
  }

  labels = { "formica.dev/pool" = "system" }

  scaling_config {
    min_size     = 2
    desired_size = 2
    max_size     = 6
  }

  update_config {
    max_unavailable = 1
  }

  # 台数は Cluster Autoscaler が決める。apply のたびに 2 台へ戻さない。
  lifecycle {
    ignore_changes = [scaling_config[0].desired_size]
  }

  # node は起動するとすぐ AWS の API と registry に出るので、NAT への経路ができてから作る。先に立つと、外に出られない node が
  # 参加できずに残る。
  depends_on = [aws_iam_role_policy_attachment.node, aws_eks_addon.vpc_cni, aws_eks_addon.before_nodes, aws_route_table_association.private]
}

# 重い sandbox を動かす node。Nitro Sandbox に対応した instance type に限り、sandbox の Pod だけが載るよう taint を付ける。
# 使わないときは 0 まで縮めて計算資源を手放す。作業領域の EBS は最初に載った AZ に固定されるので、pause した sandbox を
# 0 から戻すときに Cluster Autoscaler がその AZ の node を増やせるよう、node group を AZ ごとに分ける。
resource "aws_eks_node_group" "sandbox" {
  for_each        = { for i in range(length(aws_subnet.private)) : "az${i}" => i }
  cluster_name    = aws_eks_cluster.this.name
  node_group_name = "sandbox-${each.key}"
  node_role_arn   = aws_iam_role.node.arn
  subnet_ids      = [aws_subnet.private[each.value].id]
  instance_types  = var.sandbox_instance_types
  ami_type        = "AL2023_x86_64_STANDARD"

  launch_template {
    id      = aws_launch_template.node["sandbox"].id
    version = aws_launch_template.node["sandbox"].latest_version
  }

  labels = { "formica.dev/pool" = "sandbox" }

  taint {
    key    = "formica.dev/sandbox"
    value  = "true"
    effect = "NO_SCHEDULE"
  }

  scaling_config {
    min_size     = 0
    desired_size = 0
    max_size     = var.sandbox_max_nodes
  }

  update_config {
    max_unavailable = 1
  }

  lifecycle {
    ignore_changes = [scaling_config[0].desired_size]
  }

  # node は起動するとすぐ AWS の API と registry に出るので、NAT への経路ができてから作る。先に立つと、外に出られない node が
  # 参加できずに残る。
  depends_on = [aws_iam_role_policy_attachment.node, aws_eks_addon.vpc_cni, aws_eks_addon.before_nodes, aws_route_table_association.private]
}

# node が無くても動ける addon は node group より先に作る。aws-node は Pod Identity で CNI の権限を得るので、node が
# cluster に入る前に Pod Identity の agent と VPC CNI の関連付けが無いと、node が Ready にならず node group の作成が終わらない。
resource "aws_eks_addon" "before_nodes" {
  for_each     = toset(["kube-proxy", "eks-pod-identity-agent"])
  cluster_name = aws_eks_cluster.this.name
  addon_name   = each.value
}

# coredns は Deployment なので、node ができてから作る。
resource "aws_eks_addon" "this" {
  for_each     = toset(["coredns"])
  cluster_name = aws_eks_cluster.this.name
  addon_name   = each.value

  depends_on = [aws_eks_node_group.system]
}

# VPC CNI は、既定では NetworkPolicy を確かめない。sandbox の egress を registry の proxy だけにする NetworkPolicy を効かせるため、
# network policy agent を有効にする。
resource "aws_eks_addon" "vpc_cni" {
  cluster_name         = aws_eks_cluster.this.name
  addon_name           = "vpc-cni"
  configuration_values = jsonencode({ enableNetworkPolicy = "true" })

  pod_identity_association {
    role_arn        = aws_iam_role.vpc_cni.arn
    service_account = "aws-node"
  }

  depends_on = [aws_eks_addon.before_nodes]
}

# node の IMDS は IMDSv2 だけにし、hop limit を 1 にする。Pod から node の IAM role の認証情報を取らせない。sandbox の guest は
# hop limit を越えて届くことがあるので、届いても node の role に VPC を作り替える権限が無いようにしてある。
# formica の Pod は Pod Identity で認証情報を得るので、IMDS を使わない。
resource "aws_launch_template" "node" {
  for_each = toset(["system", "sandbox"])
  name     = "${var.name}-${each.key}"

  metadata_options {
    http_endpoint               = "enabled"
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }
}

resource "aws_eks_addon" "ebs" {
  cluster_name = aws_eks_cluster.this.name
  addon_name   = "aws-ebs-csi-driver"

  pod_identity_association {
    role_arn        = aws_iam_role.ebs_csi.arn
    service_account = "ebs-csi-controller-sa"
  }

  depends_on = [aws_eks_addon.this]
}

# Cluster Autoscaler は、node が一つも無い node group の label と taint を ASG の tag から知る。
# これが無いと、sandbox の Pod が来ても 0 の node group を増やしてよいか判断できない。
locals {
  sandbox_template_tags = {
    "k8s.io/cluster-autoscaler/node-template/label/formica.dev/pool"    = "sandbox"
    "k8s.io/cluster-autoscaler/node-template/taint/formica.dev/sandbox" = "true:NoSchedule"
  }
}

resource "aws_autoscaling_group_tag" "sandbox_template" {
  for_each               = { for pair in setproduct(keys(aws_eks_node_group.sandbox), keys(local.sandbox_template_tags)) : "${pair[0]} ${pair[1]}" => { group = pair[0], key = pair[1] } }
  autoscaling_group_name = aws_eks_node_group.sandbox[each.value.group].resources[0].autoscaling_groups[0].name

  tag {
    key                 = each.value.key
    value               = local.sandbox_template_tags[each.value.key]
    propagate_at_launch = false
  }
}
