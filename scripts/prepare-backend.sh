#!/bin/bash
# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
# Idempotent, fail-closed host preparation; no fallback to unpinned container tooling.
set -euo pipefail
export DEBIAN_FRONTEND=noninteractive
[[ "${ORCH_DATA_VOLUME_ID:-}" =~ ^vol-[0-9a-f]+$ ]] || { echo 'Missing expected persistent volume ID' >&2; exit 1; }
exec 9>/run/lock/orch-prepare.lock
flock -w 120 9
DATA=/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${ORCH_DATA_VOLUME_ID//-/}
for i in $(seq 1 120); do [ -b "$DATA" ] && break; sleep 3; done
test -b "$DATA"
# An existing installation is not restarted on a normal bring-up.
if mountpoint -q /var/lib/docker; then
  [[ "$(findmnt -n -o UUID --target /var/lib/docker)" = "$(blkid -s UUID -o value "$DATA")" ]] || { echo 'Wrong Docker data volume mounted' >&2; exit 1; }
  if command -v aws >/dev/null && command -v jq >/dev/null && command -v psql >/dev/null &&
      [[ "$(docker version --format '{{.Server.Version}}' 2>/dev/null)" = 29.10.2 ]] &&
      [[ "$(docker compose version --short 2>/dev/null | sed 's/^v//')" = 5.8.1 ]]; then
    mkdir -p /opt/orch
    exit 0
  fi
fi
apt-get -o Acquire::Retries=3 update
apt-get install -y ca-certificates curl gnupg jq postgresql-client unzip
if ! command -v aws >/dev/null 2>&1; then
  WORK=$(mktemp -d)
  curl -fsSL --retry 3 --max-time 180 https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip -o "$WORK/aws.zip"
  unzip -q "$WORK/aws.zip" -d "$WORK"
  "$WORK/aws/install" --update
fi
install -m 0755 -d /etc/apt/keyrings
curl -fsSL --retry 3 https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
chmod a+r /etc/apt/keyrings/docker.asc
echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
apt-get -o Acquire::Retries=3 update
DOCKER_VER=$(apt-cache madison docker-ce | awk '$3 ~ /(^|:)29\.10\.2([~+-]|$)/{if (!seen++) print $3}')
COMPOSE_VER=$(apt-cache madison docker-compose-plugin | awk '$3 ~ /(^|:)5\.8\.1([~+-]|$)/{if (!seen++) print $3}')
[[ -n "$DOCKER_VER" && -n "$COMPOSE_VER" ]] || { echo 'Pinned Docker or Compose version unavailable' >&2; exit 1; }
# Stop before mounting the data disk; do not format a device with any recognized signature.
systemctl stop docker docker.socket 2>/dev/null || true
if ! blkid "$DATA" >/dev/null 2>&1; then
  [[ -z "$(wipefs --noheadings --output TYPE "$DATA")" ]] || { echo 'Unrecognized existing data disk layout' >&2; exit 1; }
  mkfs.ext4 -q "$DATA"
fi
[[ "$(blkid -s TYPE -o value "$DATA")" = ext4 ]] || { echo 'Expected ext4 persistent filesystem' >&2; exit 1; }
mkdir -p /var/lib/docker
UUID=$(blkid -s UUID -o value "$DATA")
if grep -Eq '^[^#]+[[:space:]]+/var/lib/docker[[:space:]]' /etc/fstab; then
  grep -q "^UUID=$UUID /var/lib/docker " /etc/fstab || { echo 'Existing Docker mount differs from expected volume' >&2; exit 1; }
else
  echo "UUID=$UUID /var/lib/docker ext4 defaults 0 2" >> /etc/fstab
fi
mountpoint -q /var/lib/docker || mount /var/lib/docker
[[ "$(findmnt -n -o UUID --target /var/lib/docker)" = "$UUID" ]]
mkdir -p /etc/systemd/system/docker.service.d
printf '[Unit]\nRequiresMountsFor=/var/lib/docker\n' > /etc/systemd/system/docker.service.d/orch-data.conf
apt-get install -y --allow-downgrades "docker-ce=$DOCKER_VER" "docker-ce-cli=$DOCKER_VER" containerd.io "docker-compose-plugin=$COMPOSE_VER"
apt-mark hold docker-ce docker-ce-cli docker-compose-plugin
systemctl daemon-reload
systemctl enable --now docker
[[ "$(docker version --format '{{.Server.Version}}')" = 29.10.2 ]]
[[ "$(docker compose version --short | sed 's/^v//')" = 5.8.1 ]]
mkdir -p /opt/orch
