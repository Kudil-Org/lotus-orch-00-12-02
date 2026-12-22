# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
data "aws_cognito_user_pool" "existing" {
  user_pool_id = var.cognito_user_pool_id
}

locals {
  pool_domain = coalesce(data.aws_cognito_user_pool.existing.custom_domain, data.aws_cognito_user_pool.existing.domain, "unset")
  portal_url  = "https://${aws_cloudfront_distribution.orch_portal.domain_name}/"
}

resource "aws_cognito_user_pool_domain" "portal" {
  count        = local.pool_domain == "unset" ? 1 : 0
  domain       = "orch-${lower(replace(var.cognito_user_pool_id, "_", "-"))}"
  user_pool_id = var.cognito_user_pool_id
}

resource "aws_cognito_user_pool_client" "portal" {
  name                                 = "orch-web"
  user_pool_id                         = var.cognito_user_pool_id
  generate_secret                      = false
  allowed_oauth_flows_user_pool_client = true
  allowed_oauth_flows                  = ["code"]
  allowed_oauth_scopes                 = ["openid", "email", "profile"]
  supported_identity_providers         = ["COGNITO"]
  callback_urls                        = [local.portal_url]
  logout_urls                          = [local.portal_url]
  prevent_user_existence_errors        = "ENABLED"
}

output "portal_client_id" {
  value = aws_cognito_user_pool_client.portal.id
}

output "portal_domain" {
  value = local.pool_domain == "unset" ? "${aws_cognito_user_pool_domain.portal[0].domain}.auth.${var.aws_region}.amazoncognito.com" : (strcontains(local.pool_domain, ".") ? local.pool_domain : "${local.pool_domain}.auth.${var.aws_region}.amazoncognito.com")
}

output "operator_group" {
  value = var.operator_group
}
