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
        Sid      = "InvokeOwnWorker"
        Effect   = "Allow"
        Action   = ["lambda:InvokeFunction"]
        Resource = "arn:aws:lambda:${var.aws_region}:${var.aws_account_id}:function:lotus-orch-api"
      },
      {
        Sid      = "SecretsRead"
        Effect   = "Allow"
        Action   = ["secretsmanager:GetSecretValue"]
        Resource = [aws_secretsmanager_secret.orch_runtime.arn, aws_secretsmanager_secret.windmill_token.arn]
      },
      {
        Sid    = "CognitoInviteAndRead"
        Effect = "Allow"
        Action = [
          "cognito-idp:AdminCreateUser",
          "cognito-idp:AdminGetUser",
          "cognito-idp:DescribeUserPool",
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
        Sid      = "Route53DesktopDns"
        Effect   = "Allow"
        Action   = ["route53:ChangeResourceRecordSets"]
        Resource = "arn:aws:route53:::hostedzone/${local.zone_id}"
        Condition = {
          "ForAllValues:StringLike"   = { "route53:ChangeResourceRecordSetsNormalizedRecordNames" = ["office-*.${lower(var.route53_domain)}"] }
          "ForAllValues:StringEquals" = { "route53:ChangeResourceRecordSetsRecordTypes" = ["A"], "route53:ChangeResourceRecordSetsActions" = ["UPSERT", "DELETE"] }
        }
      },
      {
        Sid      = "Route53Read"
        Effect   = "Allow"
        Action   = ["route53:ListResourceRecordSets"]
        Resource = "arn:aws:route53:::hostedzone/${local.zone_id}"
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
  depends_on                     = [aws_iam_role_policy_attachment.orch_vpc_exec, aws_iam_role_policy.orch_service_permissions, aws_secretsmanager_secret_version.orch_runtime]
  function_name                  = "lotus-orch-api"
  role                           = aws_iam_role.orch_service.arn
  handler                        = "lambda.handler"
  runtime                        = "nodejs22.x"
  timeout                        = 60
  memory_size                    = 768
  reserved_concurrent_executions = 12
  filename                       = data.archive_file.service_zip.output_path
  source_code_hash               = data.archive_file.service_zip.output_base64sha256

  vpc_config {
    subnet_ids         = [aws_subnet.private_a.id, aws_subnet.private_b.id]
    security_group_ids = [aws_security_group.lambda.id]
  }

  environment {
    variables = {
      ORCH_SECRET_ARN               = aws_secretsmanager_secret.orch_runtime.arn
      ORCH_WINDMILL_TOKEN_ARN       = aws_secretsmanager_secret.windmill_token.arn
      ORCH_AWS_ACCOUNT_ID           = var.aws_account_id
      ORCH_AWS_REGION               = var.aws_region
      ORCH_SERVICE_ROLE_NAME        = aws_iam_role.orch_service.name
      ORCH_COGNITO_USER_POOL_ID     = var.cognito_user_pool_id
      ORCH_COGNITO_APP_CLIENT_ID    = var.cognito_app_client_id
      ORCH_COGNITO_PORTAL_CLIENT_ID = aws_cognito_user_pool_client.portal.id
      ORCH_OPERATOR_GROUP           = var.operator_group
      ORCH_ROUTE53_DOMAIN           = var.route53_domain
      ORCH_ROUTE53_ZONE_ID          = local.zone_id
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

# REST API supports gateway-generated Problem responses while retaining native Cognito authentication.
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

locals {
  orch_all_routes  = concat(local.authenticated_routes, local.machine_callback_routes)
  orch_route_paths = distinct([for route in local.orch_all_routes : split(" ", route)[1]])
  orch_gateway_problems = {
    UNAUTHORIZED                 = { status = 401, type = "not-signed-in", title = "A valid sign-in token is required." }
    ACCESS_DENIED                = { status = 403, type = "not-allowed", title = "This action is not allowed." }
    MISSING_AUTHENTICATION_TOKEN = { status = 404, type = "not-found", title = "The requested route was not found." }
    THROTTLED                    = { status = 429, type = "still-working", title = "Too many requests. Please retry shortly." }
    QUOTA_EXCEEDED               = { status = 429, type = "still-working", title = "Too many requests. Please retry shortly." }
    REQUEST_TOO_LARGE            = { status = 413, type = "invalid-request", title = "Request is too large." }
    BAD_REQUEST_BODY             = { status = 400, type = "invalid-request", title = "Invalid request body." }
    BAD_REQUEST_PARAMETERS       = { status = 400, type = "invalid-request", title = "Invalid request parameters." }
    INTEGRATION_TIMEOUT          = { status = 504, type = "part-not-answering", title = "The service did not respond in time." }
    INTEGRATION_FAILURE          = { status = 503, type = "part-not-answering", title = "The service could not answer." }
    DEFAULT_4XX                  = { status = 400, type = "invalid-request", title = "The request was refused." }
    DEFAULT_5XX                  = { status = 500, type = "internal", title = "The service could not answer." }
  }
  orch_route_segments = { for path in local.orch_route_paths : path => split("/", trimprefix(path, "/")) }
  orch_path_levels = { for level in range(1, 8) : tostring(level) => toset(flatten([
    for parts in values(local.orch_route_segments) : length(parts) >= level ? [join("/", slice(parts, 0, level))] : []
  ])) }
}

resource "aws_api_gateway_rest_api" "orch" {
  name = "lotus-orch-rest-api"
  endpoint_configuration { types = ["REGIONAL"] }
}

resource "aws_api_gateway_authorizer" "cognito" {
  name                           = "orch-cognito-id"
  rest_api_id                    = aws_api_gateway_rest_api.orch.id
  type                           = "COGNITO_USER_POOLS"
  provider_arns                  = ["arn:aws:cognito-idp:${var.aws_region}:${var.aws_account_id}:userpool/${var.cognito_user_pool_id}"]
  identity_source                = "method.request.header.Authorization"
  identity_validation_expression = "^(${var.cognito_app_client_id}|${aws_cognito_user_pool_client.portal.id})$"
}

resource "aws_api_gateway_resource" "level_1" {
  for_each    = local.orch_path_levels["1"]
  rest_api_id = aws_api_gateway_rest_api.orch.id
  parent_id   = aws_api_gateway_rest_api.orch.root_resource_id
  path_part   = element(split("/", each.key), 0)
}

resource "aws_api_gateway_resource" "level_2" {
  for_each    = local.orch_path_levels["2"]
  rest_api_id = aws_api_gateway_rest_api.orch.id
  parent_id   = aws_api_gateway_resource.level_1[join("/", slice(split("/", each.key), 0, 1))].id
  path_part   = element(split("/", each.key), 1)
}

resource "aws_api_gateway_resource" "level_3" {
  for_each    = local.orch_path_levels["3"]
  rest_api_id = aws_api_gateway_rest_api.orch.id
  parent_id   = aws_api_gateway_resource.level_2[join("/", slice(split("/", each.key), 0, 2))].id
  path_part   = element(split("/", each.key), 2)
}

resource "aws_api_gateway_resource" "level_4" {
  for_each    = local.orch_path_levels["4"]
  rest_api_id = aws_api_gateway_rest_api.orch.id
  parent_id   = aws_api_gateway_resource.level_3[join("/", slice(split("/", each.key), 0, 3))].id
  path_part   = element(split("/", each.key), 3)
}

resource "aws_api_gateway_resource" "level_5" {
  for_each    = local.orch_path_levels["5"]
  rest_api_id = aws_api_gateway_rest_api.orch.id
  parent_id   = aws_api_gateway_resource.level_4[join("/", slice(split("/", each.key), 0, 4))].id
  path_part   = element(split("/", each.key), 4)
}

resource "aws_api_gateway_resource" "level_6" {
  for_each    = local.orch_path_levels["6"]
  rest_api_id = aws_api_gateway_rest_api.orch.id
  parent_id   = aws_api_gateway_resource.level_5[join("/", slice(split("/", each.key), 0, 5))].id
  path_part   = element(split("/", each.key), 5)
}

resource "aws_api_gateway_resource" "level_7" {
  for_each    = local.orch_path_levels["7"]
  rest_api_id = aws_api_gateway_rest_api.orch.id
  parent_id   = aws_api_gateway_resource.level_6[join("/", slice(split("/", each.key), 0, 6))].id
  path_part   = element(split("/", each.key), 6)
}

locals {
  orch_resources = merge(
    { for path, resource in aws_api_gateway_resource.level_1 : "/${path}" => resource.id },
    { for path, resource in aws_api_gateway_resource.level_2 : "/${path}" => resource.id },
    { for path, resource in aws_api_gateway_resource.level_3 : "/${path}" => resource.id },
    { for path, resource in aws_api_gateway_resource.level_4 : "/${path}" => resource.id },
    { for path, resource in aws_api_gateway_resource.level_5 : "/${path}" => resource.id },
    { for path, resource in aws_api_gateway_resource.level_6 : "/${path}" => resource.id },
    { for path, resource in aws_api_gateway_resource.level_7 : "/${path}" => resource.id }
  )
}
resource "aws_api_gateway_method" "orch" {
  for_each      = toset(local.orch_all_routes)
  rest_api_id   = aws_api_gateway_rest_api.orch.id
  resource_id   = local.orch_resources[split(" ", each.value)[1]]
  http_method   = split(" ", each.value)[0]
  authorization = contains(local.authenticated_routes, each.value) ? "COGNITO_USER_POOLS" : "NONE"
  authorizer_id = contains(local.authenticated_routes, each.value) ? aws_api_gateway_authorizer.cognito.id : null
}
resource "aws_api_gateway_integration" "orch" {
  for_each                = aws_api_gateway_method.orch
  rest_api_id             = aws_api_gateway_rest_api.orch.id
  resource_id             = each.value.resource_id
  http_method             = each.value.http_method
  integration_http_method = "POST"
  type                    = "AWS_PROXY"
  uri                     = aws_lambda_function.orch.invoke_arn
  timeout_milliseconds    = 29000
}
resource "aws_api_gateway_gateway_response" "problem" {
  for_each      = local.orch_gateway_problems
  rest_api_id   = aws_api_gateway_rest_api.orch.id
  response_type = each.key
  status_code   = tostring(each.value.status)
  response_parameters = {
    "gatewayresponse.header.Content-Type"  = "'application/problem+json'"
    "gatewayresponse.header.Cache-Control" = "'no-store'"
  }
  response_templates = { "application/json" = jsonencode(each.value) }
}
resource "aws_api_gateway_deployment" "orch" {
  rest_api_id = aws_api_gateway_rest_api.orch.id
  triggers = { redeployment = sha256(jsonencode({
    methods      = aws_api_gateway_method.orch
    integrations = aws_api_gateway_integration.orch
    authorizer   = aws_api_gateway_authorizer.cognito
    errors       = aws_api_gateway_gateway_response.problem
  })) }
  lifecycle { create_before_destroy = true }
}

resource "aws_api_gateway_stage" "orch" {
  rest_api_id   = aws_api_gateway_rest_api.orch.id
  deployment_id = aws_api_gateway_deployment.orch.id
  stage_name    = "prod"
}

resource "aws_api_gateway_method_settings" "orch" {
  rest_api_id = aws_api_gateway_rest_api.orch.id
  stage_name  = aws_api_gateway_stage.orch.stage_name
  method_path = "*/*"
  settings {
    throttling_burst_limit = 50
    throttling_rate_limit  = 25
    metrics_enabled        = true
  }
}


resource "aws_lambda_permission" "apigw" {
  statement_id  = "AllowExecutionFromAPIGatewayRest"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.orch.function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_api_gateway_rest_api.orch.execution_arn}/*/*"
}

# The same service code can process background work without an active browser or API response.
resource "aws_cloudwatch_event_rule" "orch_recovery" {
  name                = "lotus-orch-recovery"
  schedule_expression = "rate(1 minute)"
}
resource "aws_cloudwatch_event_target" "orch_recovery" {
  rule = aws_cloudwatch_event_rule.orch_recovery.name
  arn  = aws_lambda_function.orch.arn
}
resource "aws_lambda_permission" "orch_recovery" {
  statement_id  = "AllowScheduledRecovery"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.orch.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.orch_recovery.arn
}
