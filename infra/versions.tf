# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
terraform {
  required_version = "~> 1.13.12"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "= 6.75.0"
    }
    random = {
      source  = "hashicorp/random"
      version = ">= 3.6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = ">= 2.6.0"
    }
  }
}

provider "aws" {
  region              = var.aws_region
  allowed_account_ids = [var.aws_account_id]
  default_tags {
    tags = {
      Project   = "lotus-orch"
      SOW       = "00-12-02"
      ManagedBy = "opentofu"
    }
  }
}
