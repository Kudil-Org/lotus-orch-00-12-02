# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
resource "aws_cloudfront_origin_access_control" "ui" {
  name                              = "orch-ui-oac"
  origin_access_control_origin_type = "s3"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

resource "aws_s3_bucket_policy" "ui_cloudfront" {
  bucket = aws_s3_bucket.public_assets.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid       = "PublicReadTemplates"
        Effect    = "Allow"
        Principal = "*"
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.public_assets.arn}/templates/*"
      },
      {
        Sid       = "CloudFrontReadUi"
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "s3:GetObject"
        Resource  = "${aws_s3_bucket.public_assets.arn}/ui/*"
        Condition = {
          StringEquals = {
            "AWS:SourceArn" = aws_cloudfront_distribution.orch_portal.arn
          }
        }
      }
    ]
  })
  depends_on = [aws_s3_bucket_public_access_block.public_assets]
}

resource "aws_cloudfront_distribution" "orch_portal" {
  enabled             = true
  default_root_object = "index.html"
  comment             = "Lotus Orch fixed endpoint and Standard UI"

  origin {
    domain_name              = aws_s3_bucket.public_assets.bucket_regional_domain_name
    origin_id                = "ui-s3"
    origin_path              = "/ui"
    origin_access_control_id = aws_cloudfront_origin_access_control.ui.id
  }

  origin {
    domain_name = "${aws_api_gateway_rest_api.orch.id}.execute-api.${var.aws_region}.amazonaws.com"
    origin_path = "/prod"
    origin_id   = "orch-apigw"
    custom_header {
      name  = "X-Orch-Origin"
      value = random_password.origin.result
    }
    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    allowed_methods        = ["GET", "HEAD", "OPTIONS"]
    cached_methods         = ["GET", "HEAD"]
    target_origin_id       = "ui-s3"
    viewer_protocol_policy = "redirect-to-https"
    forwarded_values {
      query_string = false
      cookies {
        forward = "none"
      }
    }
  }

  ordered_cache_behavior {
    path_pattern           = "/office/orch/*"
    allowed_methods        = ["DELETE", "GET", "HEAD", "OPTIONS", "PATCH", "POST", "PUT"]
    cached_methods         = ["GET", "HEAD"]
    target_origin_id       = "orch-apigw"
    viewer_protocol_policy = "redirect-to-https"
    min_ttl                = 0
    default_ttl            = 0
    max_ttl                = 0
    forwarded_values {
      query_string = true
      headers      = ["Authorization", "Idempotency-Key", "X-Orch-Signature", "Content-Type"]
      cookies {
        forward = "none"
      }
    }
  }




  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}
