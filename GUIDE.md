<!-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential. -->
# Orch Operating Guide (`SOW 00/12/02`)

This guide supports independent deployment, daily operation, template authoring, and acceptance testing of Orch without developer involvement.

---

## 1. Bringing Orch Up and Down

### Required Environment Inputs
Provide these four deployment inputs plus an operator Cognito sign-in token via environment variables (never commit secrets or tokens to Git):

| Variable | Purpose |
|---|---|
| `ORCH_AWS_ACCOUNT_ID` | 12-digit AWS account hosting Orch |
| `ORCH_AWS_REGION` | Single AWS region (e.g. `ap-south-1`) |
| `ORCH_COGNITO_USER_POOL_ID` | Existing Cognito User Pool ID |
| `ORCH_COGNITO_APP_CLIENT_ID` | Cognito App Client ID |
| `ORCH_LITELLM_ENDPOINT` | Existing LiteLLM base URL |
| `ORCH_ROUTE53_DOMAIN` | Root domain in Route 53 (in the same AWS account) |
| `ORCH_ROUTE53_ZONE_ID` | Route 53 Hosted Zone ID for `ORCH_ROUTE53_DOMAIN` |
| `ORCH_OPERATOR_TOKEN` | Cognito JWT bearer token for an operator in `orch-operators` |

### Bring-Up Command
```bash
npm ci
npm run build
npm run orch -- bring-up
```
`bring-up` provisions the private VPC, private Ubuntu 24.04 Intel server (`m7i-flex.xlarge`, 100 GB disk), Secrets Manager credentials, S3 CloudFormation template hosting, AWS Lambda (`nodejs22.x`), API Gateway (`/office/orch/*`), CloudFront Standard UI, Docker containers from `sow/orch.compose.yaml`, PostgreSQL `orch` database, ClickHouse `events` table, Windmill flow, and seeds the 4 Form Templates + 3 Script Templates + 1 Workflow Template (`cloud-office`).

It prints each running container's image, exact tag, and SHA-256 digest and fails if any container drifts or uses `latest`. Repeating `bring-up` is safe and creates no duplicates.

### Bring-Down Command
```bash
export ORCH_ENDPOINT="https://<your-cloudfront-domain>"
npm run orch -- bring-down
```
`bring-down` checks `GET /office/orch/customers` and **refuses with a nonzero exit code** if any customer still has an active office (`office.state` not `none` or `removed`). Once all customers have completed exit, it removes all provider resources created by `bring-up`.

---

## 2. An Operator's Day

Operators authenticate via Cognito (member of group `orch-operators`) and run either the Standard UI operator panel or the noninteractive CLI:

- **Invite a customer:**
  ```bash
  npm run orch -- invite --name "Ada Lovelace" --email "ada@example.com" --workflow cloud-office
  ```
- **See where every customer stands:**
  ```bash
  npm run orch -- customers
  ```
- **Check an office (read-only 12-value inspection):**
  ```bash
  npm run orch -- check <customer_guid>
  ```
- **Update Ubuntu packages, Google Chrome, and TLS certificate (never changes Amazon DCV or restarts automatically):**
  ```bash
  npm run orch -- update <customer_guid>
  ```
  If `restart_needed=yes` is reported, decide whether to restart:
- **Restart an office and run post-restart health check:**
  ```bash
  npm run orch -- restart <customer_guid>
  ```
- **Read a customer's 13-field office report:**
  ```bash
  npm run orch -- report <customer_guid>
  ```

Operators **cannot** open a customer's desktop (`get_desktop` returns `403 not-allowed`) and **cannot** initiate customer removal (`remove_office` returns `403 not-allowed`).

---

## 3. Adding or Updating a Template

Templates are immutable. Re-registering unchanged JSON returns the existing record; changing any field creates the next integer `version` with a new `template_guid` while active runs stay pinned to the versions they started with.

1. Author a valid Form (`form-template.schema.json`), Script (`script-template.schema.json`), or Workflow (`workflow-template.schema.json`) JSON file.
   - Do **not** include secrets, keys, tokens, or passwords (`secret-found`).
   - Forms must **not** ask for passwords, keys, tokens, OTP codes, or card numbers (`secret-asked`).
   - Register referenced Forms and Scripts **before** any Workflow that names them (`template-not-found`).
2. Register via CLI:
   ```bash
   npm run orch -- register --kind form --file ./my-form.form-template.json
   npm run orch -- register --kind script --file ./my-script.script-template.json
   npm run orch -- register --kind workflow --file ./my-workflow.workflow-template.json
   ```
3. New maintenance jobs (`check`, `update`, `restart`) automatically pick up the newest registered version of `check-office` / `update-office` with no service or UI code changes.

---

## 4. Tester Instructions (Independent Acceptance)

### Automated Local Verification (Contract, Logic, Privacy & UI)
```bash
npm run verify:p01
npm run typecheck
npm test
npm run test:e2e
```
*(Note: Local Vitest/Playwright runs validate contract schemas, RBAC, idempotency, HMAC verification, form validation, and LiteLLM privacy boundaries using local test doubles; per SOW p. 39, live AWS acceptance `A01`–`A36` requires real AWS accounts, Windmill, and EC2/DCV machines.)*

### Live Acceptance Sequence (`A01`–`A36`)
1. Prepare 1 clean provider AWS account, 2 separate customer AWS accounts (`low` capable), Cognito user pool + operator, LiteLLM endpoint, and Route 53 domain.
2. Confirm `P01`–`P09` before starting live runs.
3. Run `bring-up` and verify `A01`–`A08` (all 16 operations, auth guards, exact F17 container digests, negative templates, versioning, duplicate invite).
4. In Playwright against the live Standard UI, complete Customer 1 (`A09`–`A20`, `A22`), manually approving `customer-access.cloudformation.yaml` in AWS Console (`A13`) and recording `A13` and `A18`.
5. Pause Customer 2 at `own-aws-account` (`A21`), verify isolation (`A22`), complete Customer 2 in the second AWS account (`A23`), and take a third identity through a custom workflow (`A24`).
6. Exercise operator care (`A25`–`A28`), failed check recovery (`A29`), report & AWS CloudTrail audit (`A30`–`A31`), Customer 2 exit + manual access stack deletion (`A32`–`A33`, recording `A32`), secret/PII audit (`A34`), guarded `bring-down` (`A35`), and extra rule-breaking cases (`A36`).

### Open SOW Decisions Pending Lotus Sign-Off
Refer to `04 - Orch Gaps and Decisions Log.md` for items requiring formal Core Team confirmation prior to production launch:
- `G-02`: Negotiated fee and acceptance contact.
- `G-03`: Wildcard resources in supplied `customer-access.cloudformation.yaml`.
- `G-04`: `verify_desktop_token` machine binding via `?customer=<customer_guid>` query parameter on `verifier_address`.
- `G-05`: Model-visible tool response filtering (`sanitizeToolResultForModel`).
- `G-06`–`G-15`: `left` report state, retained developer snapshots cleanup, early role revocation, version freeze timing, readiness thresholds, `continue_run` role, and missing `certbot` field in `office-report.schema.json`.
