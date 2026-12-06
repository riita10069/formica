# formica の bus。connector がイベントを入れ、ルールが SQS の inbox に送る。archive に全部が残るので、
# Harness Improvement Loop は過去のイベントの流れを新旧の formica に流し直せる。
resource "aws_cloudwatch_event_bus" "formica" {
  name = var.name
}

resource "aws_cloudwatch_event_archive" "formica" {
  name             = "${var.name}-all"
  event_source_arn = aws_cloudwatch_event_bus.formica.arn
  retention_days   = 365
}

resource "aws_sqs_queue" "inbox_dlq" {
  name                      = "${var.name}-inbox-dlq"
  kms_master_key_id         = aws_kms_key.this.id
  message_retention_seconds = 1209600
}

resource "aws_sqs_queue" "inbox" {
  name                       = "${var.name}-inbox"
  kms_master_key_id          = aws_kms_key.this.id
  visibility_timeout_seconds = 120
  receive_wait_time_seconds  = 20
  # 失敗するたびに次に見えるまでを倍にするので、10 回でおよそ一時間半は持ちこたえる。
  redrive_policy = jsonencode({ deadLetterTargetArn = aws_sqs_queue.inbox_dlq.arn, maxReceiveCount = 10 })
}

# inbox の dead letter にイベントが入ったら alarm にする。alarm の状態変化は formica の障害として triage に届き、
# 人間にも見える。dead letter のイベントは redrive で inbox に戻せる。
resource "aws_cloudwatch_metric_alarm" "inbox_dlq" {
  alarm_name          = "${var.name}-inbox-dead-letters"
  alarm_description   = "Events formica could not route moved to the inbox dead-letter queue; redrive them to the inbox once the cause is fixed."
  namespace           = "AWS/SQS"
  metric_name         = "ApproximateNumberOfMessagesVisible"
  dimensions          = { QueueName = aws_sqs_queue.inbox_dlq.name }
  statistic           = "Maximum"
  period              = 300
  evaluation_periods  = 1
  threshold           = 0
  comparison_operator = "GreaterThanThreshold"
  treat_missing_data  = "notBreaching"
}

resource "aws_cloudwatch_event_rule" "inbox" {
  name           = "${var.name}-inbox"
  event_bus_name = aws_cloudwatch_event_bus.formica.name
  # 再生したイベントには replay-name が付く。再生は本番の inbox に混ぜない。
  event_pattern = jsonencode({ source = ["formica.connector", "formica.webhook"], "replay-name" = [{ exists = false }] })
}

resource "aws_cloudwatch_event_target" "inbox" {
  rule           = aws_cloudwatch_event_rule.inbox.name
  event_bus_name = aws_cloudwatch_event_bus.formica.name
  arn            = aws_sqs_queue.inbox.arn
}

# EventBridge は archive を作ったバスにしか再生できないので、再生も formica のバスに流す。再生は FilterArns でこのルールにだけ当て、
# このルールは replay-name の付いたイベントだけを拾って、本番の inbox とは別の queue に送る。
resource "aws_sqs_queue" "replay" {
  name                      = "${var.name}-replay"
  kms_master_key_id         = aws_kms_key.this.id
  message_retention_seconds = 86400
}

resource "aws_cloudwatch_event_rule" "replay" {
  name           = "${var.name}-replay"
  event_bus_name = aws_cloudwatch_event_bus.formica.name
  event_pattern  = jsonencode({ source = [{ prefix = "formica." }], "replay-name" = [{ exists = true }] })
}

resource "aws_cloudwatch_event_target" "replay" {
  rule           = aws_cloudwatch_event_rule.replay.name
  event_bus_name = aws_cloudwatch_event_bus.formica.name
  arn            = aws_sqs_queue.replay.arn
}

resource "aws_sqs_queue_policy" "from_events" {
  for_each  = { inbox = aws_sqs_queue.inbox, replay = aws_sqs_queue.replay }
  queue_url = each.value.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = each.value.arn
      Condition = { ArnEquals = { "aws:SourceArn" = each.key == "inbox" ? aws_cloudwatch_event_rule.inbox.arn : aws_cloudwatch_event_rule.replay.arn } }
    }]
  })
}

# CloudWatch は本物を使う。alarm の状態変化は既定のバスに出るので、alarm の queue に送り、connector が形をそろえてから
# formica のバスに入れる。そうすれば alarm も archive に残り、ほかのイベントと同じ形で再生できる。
resource "aws_sqs_queue" "alarms" {
  name                       = "${var.name}-alarms"
  kms_master_key_id          = aws_kms_key.this.id
  visibility_timeout_seconds = 60
  receive_wait_time_seconds  = 20
}

resource "aws_cloudwatch_event_rule" "alarms" {
  name = "${var.name}-alarms"
  # alarm の状態変化と、重さが 7 以上の GuardDuty の finding と、HIGH と CRITICAL の新しい Security Hub の finding を、同じ受け口に流す。
  # connector がどれも障害のイベントにそろえる (docs/incidents.md)。
  event_pattern = jsonencode({
    "$or" = [
      { source = ["aws.cloudwatch"], "detail-type" = ["CloudWatch Alarm State Change"] },
      { source = ["aws.guardduty"], "detail-type" = ["GuardDuty Finding"], detail = { severity = [{ numeric = [">=", 7] }] } },
      {
        source        = ["aws.securityhub"]
        "detail-type" = ["Security Hub Findings - Imported"]
        detail        = { findings = { Severity = { Label = ["HIGH", "CRITICAL"] }, Workflow = { Status = ["NEW"] }, RecordState = ["ACTIVE"] } }
      },
    ]
  })
}

resource "aws_cloudwatch_event_target" "alarms" {
  rule = aws_cloudwatch_event_rule.alarms.name
  arn  = aws_sqs_queue.alarms.arn
}

resource "aws_sqs_queue_policy" "alarms" {
  queue_url = aws_sqs_queue.alarms.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.alarms.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_cloudwatch_event_rule.alarms.arn } }
    }]
  })
}

# 採点する Job が自分で再生を読むための rule と queue。流す Job はこの queue を読めず、採点する側の再生のイベントを消せない。
resource "aws_sqs_queue" "replay_scorer" {
  name                      = "${var.name}-replay-scorer"
  kms_master_key_id         = aws_kms_key.this.id
  message_retention_seconds = 86400
}

resource "aws_cloudwatch_event_rule" "replay_scorer" {
  name           = "${var.name}-replay-scorer"
  event_bus_name = aws_cloudwatch_event_bus.formica.name
  event_pattern  = jsonencode({ source = [{ prefix = "formica." }], "replay-name" = [{ exists = true }] })
}

resource "aws_cloudwatch_event_target" "replay_scorer" {
  rule           = aws_cloudwatch_event_rule.replay_scorer.name
  event_bus_name = aws_cloudwatch_event_bus.formica.name
  arn            = aws_sqs_queue.replay_scorer.arn
}

resource "aws_sqs_queue_policy" "replay_scorer" {
  queue_url = aws_sqs_queue.replay_scorer.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "events.amazonaws.com" }
      Action    = "sqs:SendMessage"
      Resource  = aws_sqs_queue.replay_scorer.arn
      Condition = { ArnEquals = { "aws:SourceArn" = aws_cloudwatch_event_rule.replay_scorer.arn } }
    }]
  })
}
