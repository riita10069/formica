# 役割ごとの IAM role。EKS Pod Identity で、役割の ServiceAccount にだけ関連付ける。権限は trust.md の表のとおり最小にする。
# sandbox の ServiceAccount には何も関連付けない。isolated-sandbox の guest は Pod Identity の問い合わせを node に渡すため。guest の中で
# 答える IMDS は iam/ に 404 を返し、node の role の認証情報は渡さない。
locals {
  bucket_arn = { for k, v in aws_s3_bucket.this : k => v.arn }

  # 役割が呼べるモデルは allowed_models に並べた inference profile だけにする。foundation-model/* と inference-profile/* を許すと、
  # 誰も確かめていないモデルや、プロンプトを決めていないリージョンへ送るモデルも、役割の Pod から呼べてしまう。
  # inference profile を呼ぶと、Bedrock は profile と、送り元のリージョンの foundation model と、送り先の foundation model の
  # 三つで権限を確かめる。global の profile の送り先はリージョンも account も空の arn:aws:bedrock:::foundation-model/<model> で、
  # 地域の profile (us. や jp.) の送り先は bedrock_model_regions に書いたリージョンの foundation model になる。
  # foundation model は、並べた profile 越しに呼ぶときだけに絞る。profile を通さずにモデルを直接呼ばせない。
  bedrock_profile_prefixes = ["global", "us", "eu", "apac", "jp", "au", "ca", "us-gov"]
  bedrock_models = {
    for id in var.allowed_models : id => (
      contains(local.bedrock_profile_prefixes, split(".", id)[0]) ? join(".", slice(split(".", id), 1, length(split(".", id)))) : id
    )
  }
  bedrock_profile_arns = [for id in var.allowed_models : "arn:${data.aws_partition.current.partition}:bedrock:${var.region}:${data.aws_caller_identity.current.account_id}:inference-profile/${id}"]
  bedrock_model_arns = distinct(flatten([
    for id, model in local.bedrock_models : concat(
      [for r in distinct(concat([var.region], var.bedrock_model_regions)) : "arn:${data.aws_partition.current.partition}:bedrock:${r}::foundation-model/${model}"],
      startswith(id, "global.") ? ["arn:${data.aws_partition.current.partition}:bedrock:::foundation-model/${model}"] : [],
    )
  ]))
  bedrock_actions = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream", "bedrock:Converse", "bedrock:ConverseStream"]
  bedrock = [
    { Sid = "InvokeAllowedInferenceProfiles", Effect = "Allow", Action = local.bedrock_actions, Resource = local.bedrock_profile_arns },
    {
      Sid       = "InvokeModelsOnlyThroughAllowedProfiles"
      Effect    = "Allow"
      Action    = local.bedrock_actions
      Resource  = local.bedrock_model_arns
      Condition = { StringEquals = { "bedrock:InferenceProfileArn" = local.bedrock_profile_arns } }
    },
  ]
  kms_use = { Effect = "Allow", Action = ["kms:Decrypt", "kms:GenerateDataKey"], Resource = aws_kms_key.this.arn }
  read_fixed = {
    Effect   = "Allow"
    Action   = ["s3:GetObject", "s3:ListBucket"]
    Resource = [local.bucket_arn["fixed"], "${local.bucket_arn["fixed"]}/*"]
  }
  objects_rw = {
    Effect   = "Allow"
    Action   = ["s3:GetObject", "s3:PutObject", "s3:ListBucket"]
    Resource = [local.bucket_arn["objects"], "${local.bucket_arn["objects"]}/*"]
  }
  objects_read = {
    Effect   = "Allow"
    Action   = ["s3:GetObject", "s3:ListBucket"]
    Resource = [local.bucket_arn["objects"], "${local.bucket_arn["objects"]}/*"]
  }
  # builder が書けるのは、自分の作業ツリーの bundle と、自分の App で取った土台の bundle だけ。
  builder_bundles = {
    Effect   = "Allow"
    Action   = "s3:PutObject"
    Resource = ["${local.bucket_arn["objects"]}/bundles/builder-*", "${local.bucket_arn["objects"]}/bases/builder/*"]
  }
  # judge が書けるのは、自分の App で取った PR の head の bundle だけ。置き場を役割で分けるので、builder が judge の採点する
  # bundle を先に置くことはできない。
  judge_bases = {
    Effect   = "Allow"
    Action   = "s3:PutObject"
    Resource = "${local.bucket_arn["objects"]}/bases/judge/*"
  }
  # judge は止めた採点の作業領域を、holdout の置き場に新しいキーとして残す。scenario の値が写りうるので、builder や改善のループが
  # 読める objects には置かない。上書きはできない。
  judge_stopped = {
    Effect    = "Allow"
    Action    = "s3:PutObject"
    Resource  = "${local.bucket_arn["holdout"]}/holdout/judge-stopped/*"
    Condition = { StringEquals = { "s3:if-none-match" = "*" } }
  }
  # builder が読むのは、前の build の作業ツリーと、役割が取った土台の bundle だけ。イベントの本文の置き場も読めると、
  # 自動で merge された builder のコードが、信頼ポリシーを通らない送り手の文章を直接読める。
  builder_read = {
    Effect   = "Allow"
    Action   = "s3:GetObject"
    Resource = ["${local.bucket_arn["objects"]}/bundles/builder-*", "${local.bucket_arn["objects"]}/bases/*"]
  }
  # 評価される候補の使ったお金を数えるための、Bedrock の呼び出しの記録。
  read_usage = {
    Effect   = "Allow"
    Action   = ["s3:GetObject", "s3:ListBucket"]
    Resource = [local.bucket_arn["usage"], "${local.bucket_arn["usage"]}/*"]
  }
  read_holdout = {
    Effect   = "Allow"
    Action   = ["s3:GetObject", "s3:ListBucket"]
    Resource = [local.bucket_arn["holdout"], "${local.bucket_arn["holdout"]}/*"]
  }
  # QA は holdout に足すだけ。既に無いキーへの条件付き書き込みだけを許し、上書きと削除はできない。
  append_holdout = {
    Effect    = "Allow"
    Action    = ["s3:PutObject"]
    Resource  = "${local.bucket_arn["holdout"]}/*"
    Condition = { StringEquals = { "s3:if-none-match" = "*" } }
  }
  list_holdout = { Effect = "Allow", Action = ["s3:ListBucket"], Resource = local.bucket_arn["holdout"] }
  # QA は、自分が「どの probe でも確かめられない」と残した振る舞いのメモだけを読める。rig に probe が増えたあと、そのメモから
  # scenario を書き足す。scenario と step definition は読めない。
  read_missing_probes = { Effect = "Allow", Action = ["s3:GetObject"], Resource = "${local.bucket_arn["holdout"]}/holdout/tasks/*/missing-probes/*" }

  # 評価の流す Job は、評価の置き場だけに書き、イベントの本文と提案した commit の bundle を読む。本番の置き場には書けない。
  # 読める bundle は Meta の session が置く候補のものと、Meta が取った formica の main の土台だけ。本番の builder の成果の
  # bundle を読めると、候補がそれを写して自分の成果として返し、本番の点を自分の点にできる。土台は、今の版の再生をイメージ
  # ではなく土台のソースで流すために読む。
  evaluation_runner_objects = [
    { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject"], Resource = "${local.bucket_arn["objects"]}/evaluations/runs/*" },
    { Effect = "Allow", Action = "s3:GetObject", Resource = ["${local.bucket_arn["objects"]}/events/*", "${local.bucket_arn["objects"]}/bundles/meta*", "${local.bucket_arn["objects"]}/bases/meta/*"] },
    { Effect = "Allow", Action = "s3:ListBucket", Resource = local.bucket_arn["objects"], Condition = { StringLike = { "s3:prefix" = ["evaluations/runs/*"] } } },
  ]
  # 採点する Job は、評価の置き場とイベントの本文を読み、点の置き場にだけ書く。
  evaluation_scorer_objects = [
    # 提案した commit の bundle も読み、土台からの変更した path を自分で数える。
    { Effect = "Allow", Action = "s3:GetObject", Resource = ["${local.bucket_arn["objects"]}/evaluations/runs/*", "${local.bucket_arn["objects"]}/evaluations/scores/*", "${local.bucket_arn["objects"]}/evaluations/locks/*", "${local.bucket_arn["objects"]}/bundles/meta*", "${local.bucket_arn["objects"]}/events/*"] },
    # stop.json は、使いすぎた候補を流す Job に止めさせる印。
    { Effect = "Allow", Action = "s3:PutObject", Resource = ["${local.bucket_arn["objects"]}/evaluations/scores/*", "${local.bucket_arn["objects"]}/evaluations/runs/*/replay.json", "${local.bucket_arn["objects"]}/evaluations/runs/*/stop.json"] },
    # 採点が済んだら、流す Job の置き場を消す。あとで流れる Meta の候補が今の版の成果を写して、自分の点にできないようにする。
    { Effect = "Allow", Action = "s3:DeleteObject", Resource = "${local.bucket_arn["objects"]}/evaluations/runs/*" },
    { Effect = "Allow", Action = "s3:ListBucket", Resource = local.bucket_arn["objects"], Condition = { StringLike = { "s3:prefix" = ["evaluations/runs/*", "evaluations/scores/*"] } } },
  ]

  # archive の再生。同時に走るほかの再生のイベントは、消さずに見えるように返すので ChangeMessageVisibility も要る。
  # 再生を始められるのは採点する側だけ。流す側は、採点する側が始めた再生の様子を読み、自分の queue から受け取るだけ。
  replay_archive = [
    { Effect = "Allow", Action = "events:DescribeReplay", Resource = "arn:${data.aws_partition.current.partition}:events:${var.region}:${data.aws_caller_identity.current.account_id}:replay/formica-*" },
  ]
  # StartReplay は、再生する archive、流し込む bus、作る replay の三つすべてに許しが要る。archive だけでは AccessDenied になる。
  replay_start = {
    Effect = "Allow"
    Action = "events:StartReplay"
    Resource = [
      aws_cloudwatch_event_archive.formica.arn,
      aws_cloudwatch_event_bus.formica.arn,
      "arn:${data.aws_partition.current.partition}:events:${var.region}:${data.aws_caller_identity.current.account_id}:replay/formica-*",
    ]
  }
  # 再生を読む queue は、流す側と採点する側で分ける。片方がもう片方の再生のイベントを消せないようにする。
  replay_queue = {
    runner = { Effect = "Allow", Action = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"], Resource = aws_sqs_queue.replay.arn }
    scorer = { Effect = "Allow", Action = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"], Resource = aws_sqs_queue.replay_scorer.arn }
  }

  # web の検索とページの読み取り。検索は AgentCore の組み込みの web-search.v1、ページは組み込みのブラウザ aws.browser.v1 で、
  # どちらもアカウントの欄が aws のリソースになる。許すのは web の proxy の role だけで、役割の role には許さない。builder の process
  # では Meta が自動で merge できるコードが動くので、ブラウザの権限を持たせると、読んでよいサイトの確かめを迂回できるから。
  web = {
    Effect   = "Allow"
    Action   = ["bedrock-agentcore:InvokeWebSearch"]
    Resource = "arn:${data.aws_partition.current.partition}:bedrock-agentcore:${var.region}:aws:tool/web-search.v1"
  }
  browser = {
    Effect = "Allow"
    Action = [
      "bedrock-agentcore:StartBrowserSession", "bedrock-agentcore:GetBrowserSession", "bedrock-agentcore:StopBrowserSession",
      "bedrock-agentcore:UpdateBrowserStream", "bedrock-agentcore:ConnectBrowserAutomationStream",
    ]
    Resource = "arn:${data.aws_partition.current.partition}:bedrock-agentcore:${var.region}:aws:browser/aws.browser.v1"
  }

  # triage が本番の障害と AWS のセキュリティの finding を調べる、読むだけの操作 (docs/incidents.md)。Logs Insights は
  # observed_log_groups の log group にだけ問い合わせられ、固定層の rules の incidents.logGroups も同じものを書く。
  # DescribeAlarms、GetMetricData、GuardDuty と Security Hub の読み取りは、資源の単位で絞れない。
  observe = concat(
    [
      { Effect = "Allow", Action = ["cloudwatch:DescribeAlarms", "cloudwatch:DescribeAlarmHistory", "cloudwatch:GetMetricData"], Resource = ["*"] },
      { Effect = "Allow", Action = ["guardduty:ListDetectors", "guardduty:GetFindings", "securityhub:GetFindings"], Resource = ["*"] },
    ],
    [for s in [
      {
        Effect = "Allow"
        Action = ["logs:StartQuery"]
        # StartQuery は log group の ARN を、末尾に :* の付く形で照らすことも付かない形で照らすこともあるので、両方を書く。
        Resource = flatten([for g in var.observed_log_groups : [
          "arn:${data.aws_partition.current.partition}:logs:${var.region}:${data.aws_caller_identity.current.account_id}:log-group:${g}",
          "arn:${data.aws_partition.current.partition}:logs:${var.region}:${data.aws_caller_identity.current.account_id}:log-group:${g}:*",
        ]])
      },
      { Effect = "Allow", Action = ["logs:GetQueryResults", "logs:StopQuery"], Resource = ["*"] },
    ] : s if length(var.observed_log_groups) > 0],
  )

  # Agent の CRD から operator が作る役割。この ServiceAccount と role の関連付けは、operator が ACK の PodIdentityAssociation で作る。
  agent_roles = ["triage", "pm", "qa", "planner", "builder", "judge", "outer", "meta", "secretary"]

  # 役割の ServiceAccount と、その役割に許す操作。
  pod_roles = {
    triage = {
      service_account = "formica-triage"
      statements = concat([local.bedrock, local.kms_use, local.read_fixed, local.objects_read,
      { Effect = "Allow", Action = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:ChangeMessageVisibility"], Resource = aws_sqs_queue.inbox.arn }], local.observe)
    }
    pm      = { service_account = "formica-pm", statements = [local.bedrock, local.kms_use, local.read_fixed, local.objects_rw] }
    qa      = { service_account = "formica-qa", statements = [local.bedrock, local.kms_use, local.read_fixed, local.append_holdout, local.list_holdout, local.read_missing_probes] }
    planner = { service_account = "formica-planner", statements = [local.bedrock, local.kms_use, local.read_fixed, local.objects_rw] }
    # builder の process では Meta が自動で merge できるコードが動く。objects は読めるが、書けるのは自分の作業ツリーの bundle だけ。
    builder = { service_account = "formica-builder", statements = [local.bedrock, local.kms_use, local.read_fixed, local.builder_read, local.builder_bundles] }
    # triage は objects を読むだけで書かない。書けると、採点する Job が読む候補の bundle や plan を書き換えられる。
    # judge が書けるのは、自分で取った PR の head の bundle と、止めた採点の作業領域の包みだけ。
    judge = { service_account = "formica-judge", statements = [local.bedrock, local.kms_use, local.read_fixed, local.objects_read, local.read_holdout, local.judge_bases, local.judge_stopped] }
    outer = { service_account = "formica-outer", statements = [local.bedrock, local.kms_use, local.read_fixed, local.objects_rw] }
    meta  = { service_account = "formica-meta", statements = [local.bedrock, local.kms_use, local.read_fixed, local.objects_rw] }
    # secretary が書けるのは、話す人が formica に頼んだ文章の本文だけ。triage はそれを読み、頼んだ人を確かめてから Issue にする。
    # objects の bucket は読まない。secretary の会話は light の sandbox で動き、作業ツリーの bundle を objects から取らない。
    secretary = {
      service_account = "formica-secretary"
      statements = [local.bedrock, local.kms_use, local.read_fixed,
      { Effect = "Allow", Action = "s3:PutObject", Resource = "${local.bucket_arn["objects"]}/events/secretary%3A*" }]
    }
    # web の proxy。AgentCore の検索とブラウザを呼べる唯一の role。
    web = { service_account = "formica-web", statements = [local.kms_use, local.read_fixed, local.web, local.browser] }
    # 認証の proxy は固定層の停止スイッチを読むだけ。GitHub と Slack の秘密は Secret で持ち、AWS の権限には頼らない。
    credentials = { service_account = "formica-credentials", statements = [local.kms_use, local.read_fixed] }
    # dispatcher は固定層の scaling の上限を読むだけ。session の中身にも置き場にも触れない。
    dispatcher = { service_account = "formica-dispatcher", statements = [local.kms_use, local.read_fixed] }
    connector = {
      service_account = "formica-connector"
      statements = [local.kms_use, local.objects_rw,
        { Effect = "Allow", Action = "events:PutEvents", Resource = aws_cloudwatch_event_bus.formica.arn },
      { Effect = "Allow", Action = ["sqs:ReceiveMessage", "sqs:DeleteMessage"], Resource = aws_sqs_queue.alarms.arn }]
    }
    # 評価の流す Job。評価される formica が動くので holdout は読めず、採点の置き場にも書けない。archive を再生する。
    evaluation_runner = {
      service_account = "formica-evaluation-runner"
      namespace       = "formica-evaluation"
      statements      = concat([local.bedrock, local.kms_use, local.read_fixed], local.evaluation_runner_objects, local.replay_archive, [local.replay_queue["runner"]])
    }
    # 評価の採点の Job。固定層のイメージで judge と QA を動かし、holdout を読んで足し、採点の置き場に書く。
    evaluation_scorer = {
      service_account = "formica-evaluation-scorer"
      namespace       = "formica-evaluation"
      # 再生では、採点する側も同じ範囲を自分で archive から読み、仕事の数を決める。
      statements = concat([local.bedrock, local.kms_use, local.read_fixed, local.read_holdout, local.append_holdout, local.read_usage], local.evaluation_scorer_objects, local.replay_archive, [local.replay_start, local.replay_queue["scorer"]])
    }
  }
}

data "aws_iam_policy_document" "pod_identity" {
  statement {
    effect  = "Allow"
    actions = ["sts:AssumeRole", "sts:TagSession"]
    principals {
      type        = "Service"
      identifiers = ["pods.eks.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "pod" {
  for_each           = local.pod_roles
  name               = "${var.name}-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.pod_identity.json
}

resource "aws_iam_role_policy" "pod" {
  for_each = local.pod_roles
  role     = aws_iam_role.pod[each.key].id
  # local.bedrock は二つの statement の list なので、平らにしてから並べる。
  policy = jsonencode({ Version = "2012-10-17", Statement = flatten(each.value.statements) })
}

# Agent の役割の関連付けは operator が ACK で作るので、ここでは Agent ではない ServiceAccount だけを関連付ける。
resource "aws_eks_pod_identity_association" "pod" {
  for_each        = { for k, v in local.pod_roles : k => v if !contains(local.agent_roles, k) }
  cluster_name    = aws_eks_cluster.this.name
  namespace       = try(each.value.namespace, "formica")
  service_account = each.value.service_account
  role_arn        = aws_iam_role.pod[each.key].arn
}

# External Secrets Operator だけが formica の秘密を読む。harness は Secret をファイルとして読むだけで、Secrets Manager を知らない。
resource "aws_iam_role" "external_secrets" {
  name               = "${var.name}-external-secrets"
  assume_role_policy = data.aws_iam_policy_document.pod_identity.json
}

resource "aws_iam_role_policy" "external_secrets" {
  role = aws_iam_role.external_secrets.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"], Resource = "arn:${data.aws_partition.current.partition}:secretsmanager:${var.region}:${data.aws_caller_identity.current.account_id}:secret:${var.name}/*" },
      # 利用者のパスワードは、database の Job の置き場の store が別の role で読む。formica の store からは読ませない。
      { Effect = "Deny", Action = "secretsmanager:GetSecretValue", Resource = aws_secretsmanager_secret.this["database-roles"].arn },
      # Pod Identity の session は tag を持つので、role を引き受けるときにも tag を引き継ぐ。
      { Effect = "Allow", Action = ["sts:AssumeRole", "sts:TagSession"], Resource = aws_iam_role.database_admin_secrets.arn },
      local.kms_use,
    ]
  })
}

# Aurora の管理者の秘密と利用者のパスワードは、database の Job の namespace の store だけが、この role を assume して読む。
# formica の namespace の store から管理者の秘密を引けないようにする。
resource "aws_iam_role" "database_admin_secrets" {
  name = "${var.name}-database-admin-secrets"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { AWS = aws_iam_role.external_secrets.arn }, Action = ["sts:AssumeRole", "sts:TagSession"] }]
  })
}

resource "aws_iam_role_policy" "database_admin_secrets" {
  role = aws_iam_role.database_admin_secrets.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = ["secretsmanager:GetSecretValue", "secretsmanager:DescribeSecret"], Resource = [aws_rds_cluster.this.master_user_secret[0].secret_arn, aws_secretsmanager_secret.this["database-roles"].arn] },
      local.kms_use,
    ]
  })
}

resource "aws_eks_pod_identity_association" "external_secrets" {
  cluster_name    = aws_eks_cluster.this.name
  namespace       = "external-secrets"
  service_account = "external-secrets"
  role_arn        = aws_iam_role.external_secrets.arn
}

# 固定層に書き込める唯一の role。人間が固定層を Git に書いて apply する CI の principal だけが assume でき、
# どのループの role も assume できない。ループの role の policy には sts:AssumeRole を与えていない。
resource "aws_iam_role" "fixed_layer_apply" {
  name = "${var.name}-fixed-layer-apply"
  # どのループの role も、この role を assume できない。人間が使う CI の role だけを principal に書く。
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect = "Allow"
      Action = "sts:AssumeRole"
      # 固定層を持つ製品のリポジトリの CI の role も引き受けられる。名前で書くので、その role を作る前でも信頼の条件を書ける。
      Principal = { AWS = length(var.fixed_layer_apply_principals) + length(var.fixed_layer_repos) > 0 ? concat(var.fixed_layer_apply_principals, [for r in aws_iam_role.fixed_layer_ci : r.arn]) : ["arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:root"] }
      Condition = { ArnNotLike = { "aws:PrincipalArn" = concat([for role in aws_iam_role.pod : role.arn], [aws_iam_role.external_secrets.arn]) } }
    }]
  })
}

resource "aws_iam_role_policy" "fixed_layer_apply" {
  role = aws_iam_role.fixed_layer_apply.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      # terraform/fixed-layer の module が object を置き、tag を読み書きする。固定層から外したファイルを消すとき、AWS の provider は
      # 版を持つ bucket の object の版を並べて消すので、版の一覧と版の削除も要る。
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:DeleteObjectVersion", "s3:ListBucket", "s3:ListBucketVersions", "s3:GetObjectTagging", "s3:PutObjectTagging"], Resource = [local.bucket_arn["fixed"], "${local.bucket_arn["fixed"]}/*"] },
      { Effect = "Allow", Action = ["s3:GetObject", "s3:PutObject", "s3:ListBucket"], Resource = [local.bucket_arn["holdout"], "${local.bucket_arn["holdout"]}/*"] },
      # push の前に、同じ tag の manifest があるかを確かめるので、読み取りも要る。
      { Effect = "Allow", Action = ["ecr:PutImage", "ecr:InitiateLayerUpload", "ecr:UploadLayerPart", "ecr:CompleteLayerUpload", "ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"], Resource = [for r in aws_ecr_repository.fixed : r.arn] },
      # push の前に registry にログインする token。この操作は repository を選べず、Resource は * しか取れない。
      { Effect = "Allow", Action = "ecr:GetAuthorizationToken", Resource = "*" },
      local.kms_use,
    ]
  })
}

