# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
resource "random_password" "windmill_db_password" {
  length  = 32
  special = false
}

resource "random_password" "clickhouse_password" {
  length  = 32
  special = false
}

resource "random_password" "windmill_hmac_secret" {
  length  = 48
  special = false
}

resource "random_password" "dcv_token_secret" {
  length  = 48
  special = false
}

resource "random_password" "origin" {
  length  = 48
  special = false
}

resource "random_password" "windmill_admin" {
  length  = 48
  special = false
}

resource "aws_secretsmanager_secret" "orch_runtime" {
  name_prefix             = "lotus-orch-runtime-"
  recovery_window_in_days = 0
  description             = "Generated runtime secrets for Orch backend, signing, and tokens."
}

resource "aws_secretsmanager_secret_version" "orch_runtime" {
  secret_id = aws_secretsmanager_secret.orch_runtime.id
  secret_string = jsonencode({
    windmill_db_password = random_password.windmill_db_password.result
    clickhouse_password  = random_password.clickhouse_password.result
    windmill_hmac_secret = random_password.windmill_hmac_secret.result
    origin               = random_password.origin.result
    windmill_admin       = random_password.windmill_admin.result
    dcv_token_secret     = random_password.dcv_token_secret.result
  })
}

resource "aws_secretsmanager_secret" "windmill_token" {
  name_prefix             = "lotus-orch-windmill-token-"
  recovery_window_in_days = 0
  description             = "Windmill API token written only by authenticated backend bootstrap."
}
