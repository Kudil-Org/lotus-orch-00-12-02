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
      Resource = aws_secretsmanager_secret.orch_runtime.arn
    }]
  })
}

resource "aws_iam_instance_profile" "backend_ec2" {
  name = "orch-backend-ec2-profile"
  role = aws_iam_role.backend_ec2.name
}

resource "aws_instance" "backend" {
  ami                         = data.aws_ssm_parameter.ubuntu_2404_amd64.value
  instance_type               = "m7i-flex.xlarge"
  subnet_id                   = aws_subnet.private_a.id
  vpc_security_group_ids      = [aws_security_group.backend.id]
  iam_instance_profile        = aws_iam_instance_profile.backend_ec2.name
  associate_public_ip_address = false

  metadata_options {
    http_tokens = "required"
  }

  root_block_device {
    volume_type           = "gp3"
    volume_size           = 100
    encrypted             = true
    delete_on_termination = true
  }

  user_data = base64encode(<<-EOF
    #!/bin/bash
    set -euo pipefail
    export DEBIAN_FRONTEND=noninteractive
    apt-get update
    apt-get install -y ca-certificates curl gnupg jq postgresql-client unzip
    if ! command -v aws >/dev/null 2>&1; then
      curl -fsSL "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o /tmp/awscliv2.zip
      unzip -q /tmp/awscliv2.zip -d /tmp
      /tmp/aws/install --update
      rm -rf /tmp/aws /tmp/awscliv2.zip
    fi
    install -m 0755 -d /etc/apt/keyrings
    curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
    chmod a+r /etc/apt/keyrings/docker.asc
    echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
    apt-get update
    DOCKER_VER=$(apt-cache madison docker-ce | awk '/29\.10\.2/{print $3; exit}')
    COMPOSE_VER=$(apt-cache madison docker-compose-plugin | awk '/5\.8\.1/{print $3; exit}')
    if [ -n "$DOCKER_VER" ] && [ -n "$COMPOSE_VER" ]; then
      apt-get install -y "docker-ce=$DOCKER_VER" "docker-ce-cli=$DOCKER_VER" containerd.io "docker-compose-plugin=$COMPOSE_VER"
    else
      apt-get install -y docker-ce docker-ce-cli containerd.io docker-compose-plugin
    fi
    systemctl enable --now docker
    mkdir -p /opt/orch
  EOF
  )

  tags = {
    Name = "orch-backend"
  }
}
