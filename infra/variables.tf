# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
variable "aws_account_id" {
  type        = string
  description = "The 12-digit AWS account ID hosting Orch."
  validation {
    condition     = can(regex("^[0-9]{12}$", var.aws_account_id))
    error_message = "aws_account_id must be a 12-digit AWS account number."
  }
}

variable "aws_region" {
  type        = string
  default     = "ap-south-1"
  description = "Single AWS region hosting Orch provider infrastructure."
}

variable "cognito_user_pool_id" {
  type        = string
  description = "Existing Amazon Cognito User Pool ID used for sign-in and customer invitations."
}

variable "cognito_app_client_id" {
  type        = string
  description = "Cognito App Client ID used by the Standard UI and API Gateway JWT authorizer."
}

variable "litellm_endpoint" {
  type        = string
  description = "Existing LiteLLM OpenAI-compatible base URL for Standard UI conversation."
}

variable "litellm_model" {
  type        = string
  default     = "gpt-4o-mini"
  description = "Model identifier configured on the LiteLLM endpoint."
}

variable "route53_domain" {
  type        = string
  description = "Root Route 53 domain name hosted in this AWS account (e.g. office.example.com)."
}

variable "route53_zone_id" {
  default     = ""
  type        = string
  description = "Route 53 Hosted Zone ID for route53_domain."
}

variable "operator_group" {
  type        = string
  default     = "orch-operators"
  description = "Cognito group name identifying Lotus operators."
}

variable "service_bundle_path" {
  type        = string
  default     = "../packages/service/dist-lambda"
  description = "Path to compiled Lambda deployment bundle directory."
}

variable "ui_dist_path" {
  type        = string
  default     = "../packages/ui/dist"
  description = "Path to built Standard UI static assets."
}

data "aws_route53_zone" "existing" {
  count        = var.route53_zone_id == "" ? 1 : 0
  name         = var.route53_domain
  private_zone = false
}

locals {
  zone_id = var.route53_zone_id != "" ? var.route53_zone_id : data.aws_route53_zone.existing[0].zone_id
}

