# 本物の GitHub と Sentry の webhook を受ける公開の口。enable_public_webhooks を true にしたときだけ作り、既定では作らない。
# authorizer が URL の key を確かめ、Lambda が GitHub の X-Hub-Signature-256 や Sentry の署名を確かめ、通ったものだけを
# EventBridge に入れる。
resource "aws_iam_role" "webhook" {
  count = var.enable_public_webhooks ? 1 : 0
  name  = "${var.name}-webhook"
  assume_role_policy = jsonencode({
    Version   = "2012-10-17"
    Statement = [{ Effect = "Allow", Principal = { Service = "lambda.amazonaws.com" }, Action = "sts:AssumeRole" }]
  })
}

resource "aws_iam_role_policy" "webhook" {
  count = var.enable_public_webhooks ? 1 : 0
  role  = aws_iam_role.webhook[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      { Effect = "Allow", Action = "events:PutEvents", Resource = aws_cloudwatch_event_bus.formica.arn },
      { Effect = "Allow", Action = "s3:PutObject", Resource = "${aws_s3_bucket.this["objects"].arn}/events/*" },
      { Effect = "Allow", Action = "secretsmanager:GetSecretValue", Resource = aws_secretsmanager_secret.this["webhooks"].arn },
      { Effect = "Allow", Action = ["logs:CreateLogStream", "logs:PutLogEvents"], Resource = "${aws_cloudwatch_log_group.webhook[0].arn}:*" },
      # tracing を Active にした Lambda は、実行 role に X-Ray へ書く許しが無いと作れない。この二つは Resource を選べない。
      { Effect = "Allow", Action = ["xray:PutTraceSegments", "xray:PutTelemetryRecords"], Resource = "*" },
      local.kms_use,
    ]
  })
}

resource "aws_cloudwatch_log_group" "webhook" {
  count             = var.enable_public_webhooks ? 1 : 0
  name              = "/aws/lambda/${var.name}-webhook"
  retention_in_days = 30
  kms_key_id        = aws_kms_key.this.arn
}

resource "aws_lambda_function" "webhook" {
  count         = var.enable_public_webhooks ? 1 : 0
  function_name = "${var.name}-webhook"
  role          = aws_iam_role.webhook[0].arn
  filename      = var.webhook_lambda_zip
  # zip の中身が変わったら、関数のコードも入れ替える。
  source_code_hash = var.webhook_lambda_zip == "" ? null : filebase64sha256(var.webhook_lambda_zip)
  handler          = "lambda.handler"
  runtime          = "nodejs24.x"
  timeout          = 10
  memory_size      = 256

  environment {
    variables = {
      FORMICA_EVENT_BUS         = aws_cloudwatch_event_bus.formica.name
      FORMICA_OBJECTS_BUCKET    = aws_s3_bucket.this["objects"].bucket
      FORMICA_WEBHOOK_SECRET_ID = aws_secretsmanager_secret.this["webhooks"].name
      FORMICA_DROP_TYPES        = ""
    }
  }

  tracing_config {
    mode = "Active"
  }

  lifecycle {
    precondition {
      condition     = var.webhook_lambda_zip != ""
      error_message = "Set webhook_lambda_zip to the built Lambda package when enable_public_webhooks is true."
    }
  }
}

resource "aws_apigatewayv2_api" "webhook" {
  count         = var.enable_public_webhooks ? 1 : 0
  name          = "${var.name}-webhook"
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_integration" "webhook" {
  count                  = var.enable_public_webhooks ? 1 : 0
  api_id                 = aws_apigatewayv2_api.webhook[0].id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.webhook[0].invoke_arn
  payload_format_version = "2.0"
}

# どの route も authorizer を通す。GitHub と Sentry は SigV4 で署名できないので、webhook の URL の key を同じ Lambda が
# 秘密の入れ物の url-key と比べる。key の無い要求は API Gateway が Lambda を呼ばずに 401 で返す。本文の署名は本体が確かめる。
resource "aws_apigatewayv2_authorizer" "webhook" {
  count                             = var.enable_public_webhooks ? 1 : 0
  api_id                            = aws_apigatewayv2_api.webhook[0].id
  name                              = "${var.name}-webhook-key"
  authorizer_type                   = "REQUEST"
  authorizer_uri                    = aws_lambda_function.webhook[0].invoke_arn
  authorizer_payload_format_version = "2.0"
  enable_simple_responses           = true
  identity_sources                  = ["$request.querystring.key"]
  authorizer_result_ttl_in_seconds  = 300
}

# 受けるのは GitHub と Sentry の webhook の二つの path だけ。
resource "aws_apigatewayv2_route" "webhook" {
  for_each           = var.enable_public_webhooks ? toset(["POST /webhooks/github", "POST /webhooks/sentry"]) : toset([])
  api_id             = aws_apigatewayv2_api.webhook[0].id
  route_key          = each.value
  target             = "integrations/${aws_apigatewayv2_integration.webhook[0].id}"
  authorization_type = "CUSTOM"
  authorizer_id      = aws_apigatewayv2_authorizer.webhook[0].id
}

resource "aws_apigatewayv2_stage" "webhook" {
  count       = var.enable_public_webhooks ? 1 : 0
  api_id      = aws_apigatewayv2_api.webhook[0].id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = 50
    throttling_rate_limit  = 20
  }
}

resource "aws_lambda_permission" "webhook" {
  count         = var.enable_public_webhooks ? 1 : 0
  statement_id  = "AllowApiGateway"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.webhook[0].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.webhook[0].execution_arn}/*/*"
}
