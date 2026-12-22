# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
# Production operators can attach an existing SNS incident topic; no recipient is auto-created.
variable "ops_alarm_topic_arn" {
  type        = string
  default     = ""
  description = "Optional existing SNS topic ARN for operational alarms."
}

locals {
  orch_alarm_actions = var.ops_alarm_topic_arn == "" ? [] : [var.ops_alarm_topic_arn]
  orch_lambda_alarms = {
    Errors    = 1
    Throttles = 1
  }
}
resource "aws_cloudwatch_metric_alarm" "lambda" {
  for_each            = local.orch_lambda_alarms
  alarm_name          = "lotus-orch-${lower(each.key)}"
  namespace           = "AWS/Lambda"
  metric_name         = each.key
  dimensions          = { FunctionName = aws_lambda_function.orch.function_name }
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = each.value
  evaluation_periods  = 2
  period              = 60
  statistic           = "Sum"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.orch_alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "backend_status" {
  alarm_name          = "lotus-orch-backend-status"
  namespace           = "AWS/EC2"
  metric_name         = "StatusCheckFailed"
  dimensions          = { InstanceId = aws_instance.backend.id }
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = 1
  evaluation_periods  = 2
  period              = 60
  statistic           = "Maximum"
  treat_missing_data  = "breaching"
  alarm_actions       = local.orch_alarm_actions
}
resource "aws_cloudwatch_metric_alarm" "backlog" {
  for_each            = { OldestPendingSeconds = 300, UnresolvedEffects = 1 }
  alarm_name          = "lotus-orch-${lower(each.key)}"
  namespace           = "Lotus/Orch"
  metric_name         = each.key
  dimensions          = { Service = "lotus-orch-api" }
  comparison_operator = "GreaterThanOrEqualToThreshold"
  threshold           = each.value
  evaluation_periods  = 2
  period              = 60
  statistic           = "Maximum"
  treat_missing_data  = "notBreaching"
  alarm_actions       = local.orch_alarm_actions
}
