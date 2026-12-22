<!-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential. -->
# Orch Operating Guide (`SOW 00/12/02`)

This guide supports independent deployment, daily operation, template authoring, and acceptance testing of Orch without developer involvement.

---

## 0. Local demonstration (Windows)

Double-click `Start-Orch-Demo.cmd` in the repository. It compiles the project and opens
the demo at `http://127.0.0.1:5182`. Or run these commands in PowerShell:

```powershell
npm.cmd run build
npm.cmd run demo
```

Select **Customer** to walk through the supplied onboarding forms, cost consent, office
preview and exit. Select **Operator** to see the customers, report and care jobs.
Both roles use one **Assistant AI Chat** workspace. The customer sees a numbered progress
rail and a single conversation containing completed messages, the current template-driven
form or consent, plain-English next steps, the desktop viewer, report and removal controls.
Answer one question at a time using the composer or the contextual quick replies. The
assistant asks from the active registered Form Template, interprets private answers locally,
and keeps the original form available via **Review or fill the form manually**. Ask for
clarification, type a correction such as `change region to Mumbai`, or use **Help me choose**
for office size or location. Recommendations use only configured choices and require the
customer's choice; they are not an AWS eligibility check or a performance guarantee.
Once the form is complete, review it and use its original send button. AWS billing approval
is a separate explicit control; saying `okay` alone cannot create a machine or attest to
account ownership. No raw form answers go to the external model. The assistant shows
thinking dots during requests. Form drafts survive questions during the session; saved
workflow progress is restored on sign-in.
For operators, try `Show all customers`, `Invite Demo Person with email demo@example.test`,
`View report for Demo Person`, `Check Demo Person`, `Update Demo Person`, `Restart Demo Person`,
`Show the last job status` or `List templates`. Names and emails are resolved locally against
the authorized customer list. Read results appear in chat; invitations, maintenance and
registration require the human to confirm the in-chat review card. The local intent router
supports these commands and related phrasings; it is not unrestricted AI command execution.
Use a synthetic 12-digit AWS account number such as `111122223333`. Enter
`000000000000` to exercise failed grant and recovery. Deny the cost confirmation first
to see that work does not begin. Sign out and return to see the waiting state restored.

The Gmail/AWS sign-up links open their actual websites in a new tab. The demo's
"Open AWS CloudFormation console" link opens the official console for preview,
without prefilled demo parameters; do not create an actual stack or account for
the demo. Return to the demo and use sample details. In production, the access
grant link opens the prefilled CloudFormation quick-create review page for the
specific customer; the customer must review and intentionally approve it in AWS.

The local demo uses real UI and application logic with simulated AWS, Cognito, Windmill,
database persistence and desktop. The default chat has synthetic responses. It creates
no offices, uses no AWS credentials, sends no customer invitations, and must never be
used as a live acceptance substitute. Optional `npm.cmd run demo -- --model` calls
the configured model through a server-side proxy. The model key stays server-side.
The local demo state is in memory and resets when the server stops.
See `audit/Orch-Local-Demo.webm` for the recorded walkthrough.

---

## 1. Bringing Orch Up and Down

### Required Environment Inputs
Prepare the existing provider services and operator sign-in via environment variables using `.env.example`. Keep real values in the ignored local `.env` or secure environment. Never commit credentials, tokens or OpenTofu state:

| Variable | Purpose |
|---|---|
| `ORCH_AWS_ACCOUNT_ID` | 12-digit AWS account hosting Orch |
| `ORCH_AWS_REGION` | Single AWS region (e.g. `ap-south-1`) |
| `ORCH_COGNITO_USER_POOL_ID` | Existing Cognito User Pool ID |
| `ORCH_COGNITO_APP_CLIENT_ID` | Existing app client for the operator ID token. Bring-up creates a separate public authorization-code/PKCE portal client in the same pool. |
| `ORCH_LITELLM_ENDPOINT` | Existing LiteLLM base URL |
| `ORCH_ROUTE53_DOMAIN` | Root domain in Route 53 (in the same AWS account) |
| `ORCH_ROUTE53_ZONE_ID` | Optional explicit public hosted zone ID; otherwise locate the zone by domain. |
| `ORCH_OPERATOR_TOKEN` | Current signed Cognito ID token for an operator in `orch-operators` from the existing client |
| `ORCH_CUSTOMER1_AWS_ACCOUNT`, `ORCH_CUSTOMER2_AWS_ACCOUNT` | Two separate customer test accounts for live acceptance (distinct from each other and provider) |
| `ORCH_ENDPOINT` | Fixed URL printed by successful bring-up, for later CLI commands |

### Bring-Up Command

Windows PowerShell, from the repo root. Use Node 24 for local tooling (the deployed
Lambda runtime stays Node 22), OpenTofu 1.13.12, configured provider AWS credentials
and dependencies from the lockfile.

```powershell
npm.cmd ci
npm.cmd run verify:local
npm.cmd run preflight
npm.cmd run orch -- bring-up
```

The preflight is read-only/local, reports missing inputs, and does not deploy. The
last command creates billable resources. It verifies the operator's ID token,
provider identity and original SOW file manifest before applying infrastructure.
`bring-up` provisions the private VPC, private Ubuntu 24.04 Intel server (`m7i-flex.xlarge`, 100 GB disk), Secrets Manager credentials, S3 CloudFormation template hosting, AWS Lambda (`nodejs22.x`), API Gateway (`/office/orch/*`), CloudFront Standard UI, Docker containers from `sow/orch.compose.yaml`, PostgreSQL `orch` database, ClickHouse `events` table, Windmill flow, and seeds the 4 Form Templates + 3 Script Templates + 1 Workflow Template (`cloud-office`).

It checks each running container's image, tag and SHA-256 digest and refuses a
mismatch or `latest`. Repeat bring-up is designed to reuse the deployment and
unchanged template records. Prove this against AWS during A03/A04.

**Production hardening migration:** New deployments mount a separate encrypted 100 GB
EBS volume at `/var/lib/docker`. Do not apply this change to an existing root-disk
deployment without a verified backup, explicit data migration and restore test.
Bootstrap fails closed if Docker's data disk is not mounted. AMI/user-data changes
require an explicit reviewed upgrade, not an incidental replacement. The independent
scheduled worker advances durable operations and event delivery, so monitor dispatch
lag and pending/unknown operations (the schedule can introduce a delay). This is a
single-availability-zone backend, not a highly available database cluster.

After a verified freeze and partially failed infrastructure destroy, inspect the
current OpenTofu state before using `npm.cmd run orch -- bring-down --resume` with a
fresh operator token for the same deployment. It requires a prior valid teardown
receipt and rejects other deployment lineages or new resources. Never delete the
receipt or bypass the guard to get past an unresolved operation.

### Cognito invitation readiness

The existing user pool remains provider-owned. Bring-up prints the exact CloudFront
portal URL. Before the first real invitation, configure the existing Cognito
**invitation email** with the exact URL and both required Cognito placeholders.
For example, in the HTML body use an anchor pointing to the actual portal,
`{username}` for the login name and `{####}` for the temporary password. Orch checks
the configured template before invoking AdminCreateUser. A provider-owned Cognito
Custom Message trigger with appropriate SES delivery settings may instead use
`clientMetadata.portalUrl`; its rendered message must be verified live. A default
Cognito email without the portal link is refused. No existing pool invitation
template or trigger is silently overwritten. Confirm real invitation delivery,
first sign-in/password change, the hosted login domain, redirect and duplicate
handling using a designated test email before inviting production customers.

If the identity provider succeeds but the database commit is lost, inspect the
existing Cognito account and the invitation record before retrying. An unexplained
existing Cognito identity is deliberately refused rather than silently adopted.
The production LiteLLM endpoint must accept the portal's browser requests with the
provider's approved authorization/CORS settings. Do not embed an API key in the UI.

### Bring-Down Command
```powershell
$env:ORCH_ENDPOINT = "https://<your-cloudfront-domain>"
npm.cmd run orch -- bring-down
```

The CLI verifies operator access, matching deployment outputs and AWS account.
It refuses active offices, working runs and ongoing exits. A private SSM
command acquires the exclusive PostgreSQL lifecycle lock, rechecks the database
including working maintenance jobs, and freezes new work in one transaction.
Only after receiving the committed freeze marker does the CLI invoke destroy.
The customer-facing portal remains frozen if destroy fails or is interrupted.
An operator can still inspect the customer and template lists if the private
backend is intact. Inspect the SSM result and OpenTofu state before retrying or
recovering a partially removed deployment; never clear the freeze against an
uncertain or partially destroyed environment. Verify both refusal and complete
destruction live during A35.

---

## 2. An Operator's Day

Operators authenticate via Cognito (member of group `orch-operators`) and run either the Standard UI operator conversation or the noninteractive CLI:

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
```powershell
$env:npm_config_update_notifier = "false"
$env:DO_NOT_TRACK = "1"
npm.cmd run verify:local
```

This includes compilation, Lambda bundling, all supplied-file hash and schema
checks, Vitest, the original audit reproductions, and Playwright. The current
results and per-criterion evidence are in `audit/Implementation-Status.md`
and `audit/Local-Verification.log`.
The latest production-hardening changes and remaining limitations are tracked in
`audit/Production-Hardening-Status.md` and `audit/Production-Verification.log`.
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

## Conversation rendering and operator chat

Both customer and operator use a single chronological assistant-ui thread: workflow
questions are real assistant messages, replies follow them, and the next question is
part of the next assistant turn. While a response is in progress, its thinking dots
and progressive text are visible; the composer stays docked and the scroll-to-latest
button lets a reader return to the newest message. Reduced-motion preferences are
honored. The local demo and buffered LiteLLM responses use cancellable presentation
chunks; this is not upstream LiteLLM SSE streaming.

For example, type `Invite Demo Customer with email demo.new@example.test`, or type
`Invite a customer` and provide the requested name and email in separate messages.
Review the name, email and workflow and type `Send invite` (or press the confirmation
button). An ambiguous acknowledgement does not send an invitation; duplicate typed
confirmation without a pending invitation does not create another customer. This
local demo creates no real email or cloud resources. In production the authorized
Orch API creates the customer and Cognito handles the configured invitation delivery.
No operator PII or invite command is passed to LiteLLM. Other write operations retain
explicit confirmation controls.

## Ready office and stable chat navigation (2026-12-22)

When the customer office is ready, the persistent blue **Open my office** control in
 the assistant heading expands and scrolls to the existing inline desktop viewer.
 Hide desktop retains the mounted session; Reconnect explicitly requests a fresh
 launch token. The operator cannot access this control. Chat remains on the same
 screen and in chronological order. The current turn is the scroll anchor (rather
 than the bottom of the live workflow/report/desktop card). The Latest reply control
 returns to the newest conversation turn; users can scroll older messages manually.
 The composer prevents keyboard submission while a request/active prompt is locked.
 Manual form inputs retain their position while editing. Mobile operator tables
 identify each status, step and office value.
