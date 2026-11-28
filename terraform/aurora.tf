# session の保存先の Aurora PostgreSQL。Serverless v2 で、負荷に合わせて ACU を増減する。
# 常駐する triage と PM と KEDA の問い合わせが接続を持ち続けるので、formica が動いている間は止まらず、いちばん小さい ACU まで縮む。
# formica を止めて接続が無くなったときだけ、0 ACU まで縮めて止まる。
# node の security group からだけ届き、インターネットには出さない。
resource "aws_db_subnet_group" "this" {
  name       = var.name
  subnet_ids = aws_subnet.private[*].id
}

resource "aws_security_group" "aurora" {
  name        = "${var.name}-aurora"
  description = "Aurora reachable only from the EKS cluster"
  vpc_id      = aws_vpc.this.id

  ingress {
    description     = "PostgreSQL from the EKS cluster"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_eks_cluster.this.vpc_config[0].cluster_security_group_id]
  }

  tags = { Name = "${var.name}-aurora" }
}

resource "aws_rds_cluster" "this" {
  cluster_identifier                  = var.name
  engine                              = "aurora-postgresql"
  engine_mode                         = "provisioned"
  engine_version                      = "17.6"
  database_name                       = "formica"
  master_username                     = "formica_admin"
  manage_master_user_password         = true
  master_user_secret_kms_key_id       = aws_kms_key.this.key_id
  db_subnet_group_name                = aws_db_subnet_group.this.name
  vpc_security_group_ids              = [aws_security_group.aurora.id]
  storage_encrypted                   = true
  kms_key_id                          = aws_kms_key.this.arn
  backup_retention_period             = 7
  copy_tags_to_snapshot               = true
  deletion_protection                 = true
  skip_final_snapshot                 = false
  final_snapshot_identifier           = "${var.name}-final"
  iam_database_authentication_enabled = true

  serverlessv2_scaling_configuration {
    min_capacity             = 0
    max_capacity             = var.aurora_max_capacity
    seconds_until_auto_pause = 600
  }
}

# Aurora の writer。AZ をまたいで落ちても、もう一つの instance が引き継ぐ。
resource "aws_rds_cluster_instance" "this" {
  count               = 2
  identifier          = "${var.name}-${count.index}"
  cluster_identifier  = aws_rds_cluster.this.id
  instance_class      = "db.serverless"
  engine              = aws_rds_cluster.this.engine
  engine_version      = aws_rds_cluster.this.engine_version
  publicly_accessible = false
}
