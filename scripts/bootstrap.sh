#!/bin/bash
# Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
set -euo pipefail
cd /opt/orch
mountpoint -q /var/lib/docker || { echo 'Persistent Docker data disk is not mounted; refusing to start.' >&2; exit 1; }
export WINDMILL_DB_PASSWORD CLICKHOUSE_PASSWORD WINDMILL_HMAC_SECRET
WINDMILL_DB_PASSWORD=$(jq -er .windmill_db_password <<<"$SECRET_JSON")
CLICKHOUSE_PASSWORD=$(jq -er .clickhouse_password <<<"$SECRET_JSON")
WINDMILL_HMAC_SECRET=$(jq -er .windmill_hmac_secret <<<"$SECRET_JSON")
ADMIN_PASSWORD=$(jq -er .windmill_admin <<<"$SECRET_JSON")
export WINDMILL_BASE_URL="http://$BIND_ADDRESS:8000"
API="$WINDMILL_BASE_URL/api"
compose=(docker compose -f /opt/orch/orch.compose.yaml)
[[ "$(docker version --format '{{.Server.Version}}')" = 29.10.2 ]]
[[ "$(docker compose version --short | sed 's/^v//')" = 5.8.1 ]]
"${compose[@]}" pull
"${compose[@]}" up -d --scale windmill_worker=1 >/dev/null 2>&1 || true
"${compose[@]}" up -d
wait_ready(){
  for _ in $(seq 1 90); do
    if curl -fsS --max-time 3 "$API/version" >/dev/null 2>&1 && curl -fsS --max-time 3 "http://$BIND_ADDRESS:8123/ping" >/dev/null 2>&1; then return; fi
    sleep 5
  done
  echo 'Backend readiness timed out' >&2
  exit 1
}
wait_ready
export PGPASSWORD="$WINDMILL_DB_PASSWORD" PGHOST="$BIND_ADDRESS" PGUSER=postgres
psql -Atc "SELECT 1 FROM pg_database WHERE datname = 'orch'" | grep -qx 1 || createdb orch
psql -v ON_ERROR_STOP=1 -d orch -f /opt/orch/schema.sql >/dev/null
curl -fsS -u "orch:$CLICKHOUSE_PASSWORD" "http://$BIND_ADDRESS:8123/?database=orch" --data-binary @/opt/orch/events.clickhouse.sql
post(){
  curl --max-time 20 -fsS -X POST "$API/$1" -H "Authorization: Bearer $WM_TOKEN" -H 'Content-Type: application/json' --data-binary "$2"
}
login(){
  curl -fsS -X POST "$API/auth/login" -H 'Content-Type: application/json' --data-binary "$(jq -nc --arg p "$ADMIN_PASSWORD" '{email:"orch-admin@orch.invalid",password:$p}')" | tr -d '"'
}
# The temporary virtual superadmin exists only while provisioning the private instance.
if ! WM_TOKEN=$(login 2>/dev/null); then
  export SUPERADMIN_SECRET
  SUPERADMIN_SECRET=$(openssl rand -hex 32)
  printf 'services:\n  windmill_server:\n    environment:\n      SUPERADMIN_SECRET: ${SUPERADMIN_SECRET:?}\n' > bootstrap.yaml
  trap '"${compose[@]}" up -d --force-recreate windmill_server >/dev/null' EXIT
  "${compose[@]}" -f bootstrap.yaml up -d windmill_server
  wait_ready
  WM_TOKEN="$SUPERADMIN_SECRET"
  post users/create "$(jq -nc --arg p "$ADMIN_PASSWORD" '{email:"orch-admin@orch.invalid",password:$p,super_admin:true,skip_email:true}')" >/dev/null
  WM_TOKEN=$(login)
  "${compose[@]}" up -d --force-recreate windmill_server
  trap - EXIT
  unset SUPERADMIN_SECRET
  wait_ready
  WM_TOKEN=$(login)
fi
post users/update/admin@windmill.dev '{"disabled":true}' >/dev/null
if [[ $(post workspaces/exists '{"id":"orch"}') != true ]]; then
  post workspaces/create '{"id":"orch","name":"orch"}' >/dev/null
fi
if [[ $(curl -fsS "$API/w/orch/folders/exists/orch" -H "Authorization: Bearer $WM_TOKEN") != true ]]; then
  WM_USER=$(curl -fsS "$API/w/orch/users/whoami" -H "Authorization: Bearer $WM_TOKEN" | jq -r .username)
  post w/orch/folders/create "$(jq -nc --arg u "u/$WM_USER" '{name:"orch",display_name:"Orch",owners:[$u],extra_perms:{}}')" >/dev/null
fi
var_set(){
  local body
  body=$(jq -nc --arg path "f/orch/$1" --arg val "$2" --argjson sensitive "$3" '{path:$path,value:$val,is_secret:$sensitive,description:"Managed by Orch"}')
  post w/orch/variables/create "$body" >/dev/null 2>&1 || post "w/orch/variables/update/f/orch/$1" "$body" >/dev/null
}
var_set hmac_secret "$WINDMILL_HMAC_SECRET" true
var_set endpoint "$PORTAL" false
post w/orch/flows/create @/opt/orch/flow-create.json >/dev/null 2>&1 || post w/orch/flows/update/f/orch/workflow_runner @/opt/orch/flow-create.json >/dev/null
EXISTING=$(aws secretsmanager get-secret-value --region "$REGION" --secret-id "$TOKEN_SECRET_ID" --query SecretString --output text 2>/dev/null || true)
if [[ -z "$EXISTING" ]] || ! curl -fsS -H "Authorization: Bearer $EXISTING" "$API/w/orch/flows/get/f/orch/workflow_runner" >/dev/null 2>&1; then
  TOKEN=$(post users/tokens/create '{"label":"orch-lambda"}' | tr -d '"')
  [[ -n "$TOKEN" ]]
  aws secretsmanager put-secret-value --region "$REGION" --secret-id "$TOKEN_SECRET_ID" --secret-string "$TOKEN" >/dev/null
fi
verify(){
  local service=$1 expected=$2 replicas=$3 actual running digest
  mapfile -t ids < <("${compose[@]}" ps -q "$service")
  [[ "${#ids[@]}" -eq "$replicas" ]] || { echo "Missing $service replicas" >&2; exit 1; }
  for id in "${ids[@]}"; do
    actual=$(docker inspect --format '{{.Config.Image}}' "$id")
    running=$(docker inspect --format '{{.Image}}' "$id")
    [[ $actual == "$expected" && $(docker inspect --format '{{.State.Running}}' "$id") == true ]]
    [[ $running == "$(docker image inspect --format '{{.Id}}' "$expected")" ]]
    digest=$(docker image inspect --format '{{index .RepoDigests 0}}' "$running")
    [[ $digest =~ @sha256:[a-f0-9]{64}$ ]]
    printf '%s %s %s %s\n' "$service" "$id" "$actual" "$digest"
  done
}
