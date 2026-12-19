# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
resource "aws_s3_bucket" "public_assets" {
  bucket_prefix = "lotus-orch-assets-${var.aws_account_id}-"
  force_destroy = true
}

resource "aws_s3_bucket_public_access_block" "public_assets" {
  bucket                  = aws_s3_bucket.public_assets.id
  block_public_acls       = true
  block_public_policy     = false
  ignore_public_acls      = true
  restrict_public_buckets = false
}

resource "aws_s3_bucket_policy" "public_templates_read" {
  bucket = aws_s3_bucket.public_assets.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "PublicReadTemplatesAndUi"
      Effect    = "Allow"
      Principal = "*"
      Action    = "s3:GetObject"
      Resource  = "${aws_s3_bucket.public_assets.arn}/templates/*"
    }]
  })
  depends_on = [aws_s3_bucket_public_access_block.public_assets]
}

resource "aws_s3_object" "customer_access_cfn" {
  bucket       = aws_s3_bucket.public_assets.id
  key          = "templates/customer-access.cloudformation.yaml"
  source       = "${path.module}/../sow/customer-access.cloudformation.yaml"
  etag         = filemd5("${path.module}/../sow/customer-access.cloudformation.yaml")
  content_type = "application/x-yaml"
}

resource "aws_s3_object" "cloud_office_cfn" {
  bucket       = aws_s3_bucket.public_assets.id
  key          = "templates/cloud-office.cloudformation.yaml"
  source       = "${path.module}/../sow/cloud-office.cloudformation.yaml"
  etag         = filemd5("${path.module}/../sow/cloud-office.cloudformation.yaml")
  content_type = "application/x-yaml"
}
