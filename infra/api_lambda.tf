# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
resource "aws_iam_role" "orch_service" {
  name = "orch-service-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "orch_vpc_exec" {
  role       = aws_iam_role.orch_service.name
  policy_arn = "arn:aws:iam::aws:policy/service-role/AWSLambdaVPCAccessExecutionRole"
}

resource "aws_iam_role_policy" "orch_service_permissions" {
  name = "orch-service-permissions"
  role = aws_iam_role.orch_service.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "SecretsRead"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = aws_secretsmanager_secret.orch_runtime.arn
      },
      {
        Sid    = "CognitoInviteAndRead"
        Effect = "Allow"
        Action = [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminGetUser",
          "cognito-idp:AdminListGroupsForUser"
        ]
        Resource = "arn:aws:cognito-idp:${var.aws_region}:${var.aws_account_id}:userpool/${var.cognito_user_pool_id}"
      },
      {
        Sid      = "AssumeCustomerOfficeRole"
        Effect   = "Allow"
        Action   = ["sts:AssumeRole"]
        Resource = "arn:aws:iam::*:role/lotus-office-access"
      },
      {
        Sid    = "Route53DesktopDns"
        Effect = "Allow"
        Action = [
          "route53:ChangeResourceRecordSets",
          "route53:ListResourceRecordSets"
        ]
        Resource = "arn:aws:route53:::hostedzone/${var.route53_zone_id}"
      }
    ]
  })
}

data "archive_file" "service_zip" {
  type        = "zip"
  source_dir  = "${path.module}/${var.service_bundle_path}"
  output_path = "${path.module}/.build/orch-service.zip"
}

resource "aws_lambda_function" "orch" {
  function_name    = "lotus-orch-api"
  role             = aws_iam_role.orch_service.arn
  handler          = "lambda.handler"
  runtime          = "nodejs22.x"
  timeout          = 60
  memory_size      = 512
  filename         = data.archive_file.service_zip.output_path
  source_code_hash = data.archive_file.service_zip.output_base64sha256

  vpc_config {
    subnet_ids         = [aws_subnet.private_a.id, aws_subnet.private_b.id]
    security_group_ids = [aws_security_group.lambda.id]
  }

  environment {
    variables = {
      ORCH_SECRET_ARN               = aws_secretsmanager_secret.orch_runtime.arn
      ORCH_AWS_ACCOUNT_ID           = var.aws_account_id
      ORCH_AWS_REGION               = var.aws_region
      ORCH_SERVICE_ROLE_NAME        = aws_iam_role.orch_service.name
      ORCH_COGNITO_USER_POOL_ID     = var.cognito_user_pool_id
      ORCH_COGNITO_APP_CLIENT_ID    = var.cognito_app_client_id
      ORCH_OPERATOR_GROUP           = var.operator_group
      ORCH_ROUTE53_DOMAIN           = var.route53_domain
      ORCH_ROUTE53_ZONE_ID          = var.route53_zone_id
      ORCH_PG_HOST                  = aws_instance.backend.private_ip
      ORCH_WINDMILL_URL             = "http://${aws_instance.backend.private_ip}:8000"
      ORCH_CLICKHOUSE_URL           = "http://${aws_instance.backend.private_ip}:8123"
      ORCH_CUSTOMER_ACCESS_CFN_URL  = "https://${aws_s3_bucket.public_assets.bucket_regional_domain_name}/${aws_s3_object.customer_access_cfn.key}"
      ORCH_CLOUD_OFFICE_CFN_URL     = "https://${aws_s3_bucket.public_assets.bucket_regional_domain_name}/${aws_s3_object.cloud_office_cfn.key}"
      ORCH_UI_URL                   = "https://${aws_cloudfront_distribution.orch_portal.domain_name}"
      ORCH_ENDPOINT_URL             = "https://${aws_cloudfront_distribution.orch_portal.domain_name}"
    }
  }
}

resource "aws_apigatewayv2_api" "orch" {
  name          = "lotus-orch-http-api"
  protocol_type = "HTTP"
  cors_configuration {
    allow_origins = ["https://${aws_cloudfront_distribution.orch_portal.domain_name}"]
    allow_methods = ["GET", "POST", "OPTIONS"]
    allow_headers = ["authorization", "content-type", "idempotency-key"]
    max_age       = 3600
  }
}

resource "aws_apigatewayv2_authorizer" "cognito" {
  api_id           = aws_apigatewayv2_api.orch.id
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]
  name             = "orch-cognito-jwt"

  jwt_configuration {
    audience = [var.cognito_app_client_id]
    issuer   = "https://cognito-idp.${var.aws_region}.amazonaws.com/${var.cognito_user_pool_id}"
  }
}

resource "aws_apigatewayv2_integration" "orch_lambda" {
  api_id                 = aws_apigatewayv2_api.orch.id
  integration_type       = "AWS_PROXY"
  integration_uri        = aws_lambda_function.orch.invoke_arn
  payload_format_version = "2.0"
}

locals {
  authenticated_routes = [
    "POST /office/orch/templates",
    "GET /office/orch/templates",
    "GET /office/orch/templates/{template_guid}",
    "POST /office/orch/customers",
    "GET /office/orch/customers",
    "GET /office/orch/customers/{customer_guid}",
    "GET /office/orch/customers/{customer_guid}/run",
    "POST /office/orch/customers/{customer_guid}/run/answers",
    "POST /office/orch/customers/{customer_guid}/run/continuation",
    "GET /office/orch/customers/{customer_guid}/desktop",
    "GET /office/orch/customers/{customer_guid}/report",
    "POST /office/orch/customers/{customer_guid}/jobs",
    "GET /office/orch/customers/{customer_guid}/jobs/{job_guid}",
    "POST /office/orch/customers/{customer_guid}/removal"
  ]
  machine_callback_routes = [
    "POST /office/orch/desktop-tokens",
    "POST /office/orch/step-results"
  ]
}

resource "aws_apigatewayv2_route" "authenticated" {
  for_each           = toset(local.authenticated_routes)
  api_id             = aws_apigatewayv2_api.orch.id
  route_key          = each.value
  target             = "integrations/${aws_apigatewayv2_integration.orch_lambda.id}"
  authorization_type = "JWT"
  authorizer_id      = aws_apigatewayv2_authorizer.cognito.id
}

resource "aws_apigatewayv2_route" "machine_callbacks" {
  for_each  = toset(local.machine_callback_routes)
  api_id    = aws_apigatewayv2_api.orch.id
  route_key = each.value
  target    = "integrations/${aws_apigatewayv2_integration.orch_lambda.id}"
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.orch.id
  name        = "$default"
  auto_deploy = true

  default_route_settings {
    throttling_burst_limit = 50
    throttling_rate_limit  = 25
  }
}

resource "aws_lambda_permission" "apigw" {
  statement_id  = "AllowExecutionFromAPIGateway"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.orch.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_api.orch.execution_arn}/*/*"
}
