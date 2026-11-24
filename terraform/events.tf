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
  redrive_policy             = jsonencode({ deadLetterTargetArn = aws_sqs_queue.inbox_dlq.arn, maxReceiveCount = 5 })
}

resource "aws_cloudwatch_event_rule" "inbox" {
  name           = "${var.name}-inbox"
  event_bus_name = aws_cloudwatch_event_bus.formica.name
  event_pattern  = jsonencode({ source = ["formica.connector", "formica.webhook"] })
}

resource "aws_cloudwatch_event_target" "inbox" {
  rule           = aws_cloudwatch_event_rule.inbox.name
  event_bus_name = aws_cloudwatch_event_bus.formica.name
  arn            = aws_sqs_queue.inbox.arn
}

# 再生は本番の inbox に混ざらないよう、別のバスと queue に流す。
resource "aws_cloudwatch_event_bus" "replay" {
  name = "${var.name}-replay"
}

resource "aws_sqs_queue" "replay" {
  name                      = "${var.name}-replay"
  kms_master_key_id         = aws_kms_key.this.id
  message_retention_seconds = 86400
}

resource "aws_cloudwatch_event_rule" "replay" {
  name           = "${var.name}-replay"
  event_bus_name = aws_cloudwatch_event_bus.replay.name
  event_pattern  = jsonencode({ source = [{ prefix = "formica." }] })
}

resource "aws_cloudwatch_event_target" "replay" {
  rule           = aws_cloudwatch_event_rule.replay.name
  event_bus_name = aws_cloudwatch_event_bus.replay.name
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
  name          = "${var.name}-alarms"
  event_pattern = jsonencode({ source = ["aws.cloudwatch"], "detail-type" = ["CloudWatch Alarm State Change"] })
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
