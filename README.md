<!-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential. -->
# Orch (`SOW 00/12/02`)

Orch (`/office/orch`) is the customer onboarding and office lifecycle service for **Lotus Cloud Office**. It guides invited business owners through setting up their own Gmail and AWS accounts, granting cross-account CloudFormation access, provisioning an Ubuntu 24.04 + Amazon DCV cloud desktop in their own AWS account, running lifecycle maintenance (`check`, `update`, `restart`), and cleanly exiting on customer request.

---

## Repository Layout

| Path | Purpose |
|---|---|
| `packages/shared` | Shared TypeScript types, schema registry, template validators, secret scanning, and OpenAPI tool parser |
| `packages/service` | AWS Lambda HTTP router (`/office/orch`), workflow/lifecycle orchestration, PostgreSQL store, ClickHouse event sink, Cognito auth, and AWS gateway |
| `packages/cli` | Non-interactive operator CLI (`bring-up`, `bring-down`, `register`, `invite`, `customers`, `check`, `update`, `restart`, `report`) |
| `packages/ui` | Unified `assistant-ui` React web application for customer onboarding, desktop access, exit flow, and operator workflows |
| `infra/` | OpenTofu infrastructure definitions (`api_lambda.tf`, `backend_ec2.tf`, `cognito.tf`, `monitoring.tf`, `secrets.tf`, `ui_hosting.tf`, etc.) |
| `windmill/` | Exported reusable Windmill coordinator flow (`orch_workflow_runner.flow.json`) |
| `sow/` | Original 20 supplier-provided SOW schemas, workflow/form/script templates, CloudFormation stacks, OpenAPI contract, and Compose manifest |
| `scripts/` | Build, SOW integrity (`verify-p01.mjs`), EC2 host bootstrap (`prepare-backend.sh`, `bootstrap.sh`), local demo (`local-demo.mjs`), and live acceptance preflight (`run-live-acceptance.mjs`) |
| `tests/` | Unit, integration, durability/recovery, and Playwright browser E2E suites |
| `audit/` | Regression scripts and status/verification records |

---

## Documentation

* **[GUIDE.md](./GUIDE.md)** — Local demo, AWS `bring-up` / `bring-down`, daily operator workflows, template authoring, and acceptance testing
* **[PREAMBLE.md](./PREAMBLE.md)** — Open-source component versions and licenses (`H02`)
* **[AI_LOG.md](./AI_LOG.md)** — Development AI usage log (`H07`)
* **[implementation.md](./implementation.md)** — Audit remediation notes and production release gates

---

## Local Quick Start (Windows PowerShell)

### 1. Install & Build
```powershell
npm.cmd ci
npm.cmd run build
```

### 2. Run Local Verification
```powershell
npm.cmd run verify:local
```
This runs TypeScript & UI builds, the Lambda ESM bundle (`bundle:lambda`), original SOW file manifest checks (`verify:p01`), Vitest unit/integration tests, audit regression probes (`test:audit`), and Playwright browser E2E tests (`test:e2e`) using local in-memory test doubles.

### 3. Start the Local Demo
Double-click `Start-Orch-Demo.cmd`, or run:
```powershell
npm.cmd run demo
```
Open `http://127.0.0.1:5182/` to preview both the **Customer** onboarding/assistant flow and **Operator** workspace using simulated AWS/Windmill/database state (resets on restart; creates no real AWS resources).

---

## Live Deployment & Acceptance

1. Copy `.env.example` to a local ignored `.env` and configure provider values (`ORCH_AWS_ACCOUNT_ID`, `ORCH_AWS_REGION`, `ORCH_COGNITO_USER_POOL_ID`, `ORCH_COGNITO_APP_CLIENT_ID`, `ORCH_LITELLM_ENDPOINT`, `ORCH_ROUTE53_DOMAIN`, `ORCH_OPERATOR_TOKEN`). Never commit `.env` or OpenTofu state files.
2. Run read-only preflight checks:
   ```powershell
   npm.cmd run preflight
   ```
3. See **[GUIDE.md](./GUIDE.md)** for full `bring-up`, `bring-down`, and live AWS acceptance (`P01`–`P09`, `A01`–`A36`, `H01`–`H07`) procedures.
