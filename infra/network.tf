# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
data "aws_availability_zones" "available" {
  state = "available"
}

resource "aws_vpc" "orch" {
  cidr_block           = "10.42.0.0/16"
  enable_dns_hostnames = true
  enable_dns_support   = true
  tags = {
    Name = "orch-vpc"
  }
}

resource "aws_internet_gateway" "orch" {
  vpc_id = aws_vpc.orch.id
  tags = {
    Name = "orch-igw"
  }
}

resource "aws_subnet" "public" {
  vpc_id                  = aws_vpc.orch.id
  cidr_block              = "10.42.1.0/24"
  availability_zone       = data.aws_availability_zones.available.names[0]
  map_public_ip_on_launch = true
  tags = {
    Name = "orch-public-1"
  }
}

resource "aws_subnet" "private_a" {
  vpc_id            = aws_vpc.orch.id
  cidr_block        = "10.42.10.0/24"
  availability_zone = data.aws_availability_zones.available.names[0]
  tags = {
    Name = "orch-private-a"
  }
}

resource "aws_subnet" "private_b" {
  vpc_id            = aws_vpc.orch.id
  cidr_block        = "10.42.11.0/24"
  availability_zone = data.aws_availability_zones.available.names[1]
  tags = {
    Name = "orch-private-b"
  }
}

resource "aws_eip" "nat" {
  domain = "vpc"
  tags = {
    Name = "orch-nat-eip"
  }
}

resource "aws_nat_gateway" "orch" {
  allocation_id = aws_eip.nat.id
  subnet_id     = aws_subnet.public.id
  depends_on    = [aws_internet_gateway.orch]
  tags = {
    Name = "orch-nat"
  }
}

resource "aws_route_table" "public" {
  vpc_id = aws_vpc.orch.id
  route {
    cidr_block = "0.0.0.0/0"
    gateway_id = aws_internet_gateway.orch.id
  }
  tags = {
    Name = "orch-public-rt"
  }
}

resource "aws_route_table_association" "public" {
  subnet_id      = aws_subnet.public.id
  route_table_id = aws_route_table.public.id
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.orch.id
  route {
    cidr_block     = "0.0.0.0/0"
    nat_gateway_id = aws_nat_gateway.orch.id
  }
  tags = {
    Name = "orch-private-rt"
  }
}

resource "aws_route_table_association" "private_a" {
  subnet_id      = aws_subnet.private_a.id
  route_table_id = aws_route_table.private.id
}

resource "aws_route_table_association" "private_b" {
  subnet_id      = aws_subnet.private_b.id
  route_table_id = aws_route_table.private.id
}

resource "aws_security_group" "lambda" {
  name        = "orch-lambda-sg"
  description = "Security group for Orch API Lambda in private subnets"
  vpc_id      = aws_vpc.orch.id

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}

resource "aws_security_group" "backend" {
  name        = "orch-backend-sg"
  description = "Private Windmill, PostgreSQL, and ClickHouse server - no public ingress"
  vpc_id      = aws_vpc.orch.id

  ingress {
    description     = "PostgreSQL from Orch Lambda"
    from_port       = 5432
    to_port         = 5432
    protocol        = "tcp"
    security_groups = [aws_security_group.lambda.id]
  }

  ingress {
    description     = "Windmill API from Orch Lambda"
    from_port       = 8000
    to_port         = 8000
    protocol        = "tcp"
    security_groups = [aws_security_group.lambda.id]
  }

  ingress {
    description     = "ClickHouse HTTP from Orch Lambda"
    from_port       = 8123
    to_port         = 8123
    protocol        = "tcp"
    security_groups = [aws_security_group.lambda.id]
  }

  egress {
    from_port   = 0
    to_port     = 0
    protocol    = "-1"
    cidr_blocks = ["0.0.0.0/0"]
  }
}
