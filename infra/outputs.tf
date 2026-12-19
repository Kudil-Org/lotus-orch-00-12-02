# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
output "orch_endpoint" {
  value       = "https://${aws_cloudfront_distribution.orch_portal.domain_name}"
  description = "The single fixed Orch public endpoint serving Standard UI and /office/orch."
}

output "api_gateway_endpoint" {
  value       = aws_apigatewayv2_api.orch.api_endpoint
  description = "Underlying AWS API Gateway HTTP API endpoint."
}

output "ui_bucket" {
  value       = aws_s3_bucket.public_assets.id
  description = "S3 bucket storing public CloudFormation templates and Standard UI assets."
}

output "cloudfront_distribution_id" {
  value       = aws_cloudfront_distribution.orch_portal.id
  description = "CloudFront distribution ID for cache invalidation."
}

output "backend_instance_id" {
  value       = aws_instance.backend.id
  description = "Private EC2 instance running Windmill, PostgreSQL, and ClickHouse."
}

output "backend_private_ip" {
  value       = aws_instance.backend.private_ip
  description = "Private IP of the backend server."
}

output "service_role_arn" {
  value       = aws_iam_role.orch_service.arn
  description = "Service IAM role ARN trusted by customer-access.cloudformation.yaml."
}

output "secret_arn" {
  value       = aws_secretsmanager_secret.orch_runtime.arn
  description = "Secrets Manager ARN storing generated database and signing secrets."
}

output "customer_access_template_url" {
  value       = "https://${aws_s3_bucket.public_assets.bucket_regional_domain_name}/${aws_s3_object.customer_access_cfn.key}"
  description = "Public S3 URL for customer-access.cloudformation.yaml."
}

output "cloud_office_template_url" {
  value       = "https://${aws_s3_bucket.public_assets.bucket_regional_domain_name}/${aws_s3_object.cloud_office_cfn.key}"
  description = "Public S3 URL for cloud-office.cloudformation.yaml."
}
