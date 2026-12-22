# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
data "aws_ssm_parameter" "ubuntu_2404_amd64" {
  name = "/aws/service/canonical/ubuntu/server/24.04/stable/current/amd64/hvm/ebs-gp3/ami-id"
}

resource "aws_iam_role" "backend_ec2" {
  name = "orch-backend-ec2-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ec2.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy_attachment" "backend_ssm" {
  role       = aws_iam_role.backend_ec2.name
  policy_arn = "arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore"
}

resource "aws_iam_role_policy" "backend_secrets" {
  name = "orch-backend-secrets-read"
  role = aws_iam_role.backend_ec2.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["secretsmanager:GetSecretValue", "secretsmanager:PutSecretValue"]
      Resource = [aws_secretsmanager_secret.orch_runtime.arn, aws_secretsmanager_secret.windmill_token.arn]
    }]
  })
}

resource "aws_iam_instance_profile" "backend_ec2" {
  name = "orch-backend-ec2-profile"
  role = aws_iam_role.backend_ec2.name
}

resource "aws_ebs_volume" "backend_data" {
  availability_zone = aws_subnet.private_a.availability_zone
  encrypted         = true
  type              = "gp3"
  size              = 100
  tags              = { Name = "orch-backend-data" }
}

resource "aws_instance" "backend" {
  ami                         = data.aws_ssm_parameter.ubuntu_2404_amd64.value
  instance_type               = "m7i-flex.xlarge"
  subnet_id                   = aws_subnet.private_a.id
  vpc_security_group_ids      = [aws_security_group.backend.id]
  iam_instance_profile        = aws_iam_instance_profile.backend_ec2.name
  associate_public_ip_address = false
  # Upstream AMI changes must be handled as an explicit, backed-up upgrade, not a surprise replacement.
  lifecycle {
    ignore_changes = [ami, user_data, user_data_base64]
  }

  metadata_options {
    http_tokens = "required"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 100
    encrypted             = true
    delete_on_termination = true
  }

  depends_on = [aws_route_table_association.private_a, aws_route_table_association.public, aws_iam_role_policy_attachment.backend_ssm]
  # The same idempotent preparation script is used by cloud-init and SSM repair.
  user_data_base64 = base64encode(join("\n", ["#!/bin/bash", "export ORCH_DATA_VOLUME_ID=${aws_ebs_volume.backend_data.id}", file("${path.module}/../scripts/prepare-backend.sh")]))

  tags = {
    Name = "orch-backend"
  }
}

resource "aws_volume_attachment" "backend_data" {
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.backend_data.id
  instance_id                    = aws_instance.backend.id
  stop_instance_before_detaching = true
}
