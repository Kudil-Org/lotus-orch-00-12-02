<!-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential. -->
# Orch Development AI Log (`AI_LOG.md`, H07)

Per SOW 00/12/02 (p. 7, p. 47): AI coding assistance was used throughout development with zero secrets, passwords, tokens, or AWS credentials provided to any AI tool.

## Session Log (`2026-12-19`)

1. **Contract & Documentation Review (`S01`)**
   - Verified byte counts and SHA-256 hashes of `SOW 00 12 02 Orch.pdf` (`78ae4874...`) and `SOW 00 12 02 Orch.zip` (`9c2ce4b5...`, 21 entries) against `02 - Orch ZIP Inventory.md`.
   - Read all 9 engineering documents (`01`–`09`), the 47-page SOW PDF, and all 20 supplied baseline files.
   - Reported pre-start environment blockers (`P02`–`P09`, Lotus Git repo, AWS accounts, Cognito, LiteLLM, Route 53, Docker, OpenTofu) and open SOW gaps (`G-02`–`G-15`).
   - Built `scripts/verify-p01.mjs` using `ajv@8.20.0` (Draft 2020-12 with `allowUnionTypes: true` for `event.schema.json`) and `js-yaml@5.6.1`; all 20 baseline files passed.

2. **Infrastructure & Backend Service (`S02`–`S04`, `S07`–`S11`)**
   - Authored OpenTofu 1.13.12 (`hashicorp/aws` 6.75.0) modules in `infra/` provisioning private VPC/subnets, NAT, private Ubuntu 24.04 Intel server (`m7i-flex.xlarge`, 100 GB encrypted gp3), Secrets Manager secrets, S3 template hosting, Lambda (`nodejs22.x`), API Gateway HTTP API (`/office/orch/*`) with Cognito JWT authorizer, and CloudFront portal.
   - Built `@lotus-orch/shared` (strict TS 7.1.2 types, RFC 8785 canonical SHA-256 fingerprinting, RFC 9562 UUIDv7, Ajv 8.20.0 schema + service-rule validators, OpenAPI 3.2 -> 14-tool generator).
   - Built `@lotus-orch/service` (PostgreSQL `orch` schema + parameterized `PostgresOrchStore`, ClickHouse `ClickHouseEventSink` validated against `event.schema.json`, `CognitoAuthVerifier` + HMAC-SHA256 verification, `RealAwsGateway`, `HttpWindmillClient`, `OrchService`, `OrchRouter`, AWS Lambda entrypoint).

3. **Windmill Flow, CLI & Standard UI (`S04`–`S05`, `S10`)**
   - Authored single generic Windmill flow `windmill/orch_workflow_runner.flow.json` supporting all 6 step kinds, suspension on waiting steps, `<= 1/min` polling, and HMAC-SHA256 signed callbacks.
   - Built `@lotus-orch/cli` with all 9 noninteractive commands (`bring-up`, `register`, `invite`, `customers`, `check`, `update`, `restart`, `report`, `bring-down`), fixing YAML `<<: *windmill` merge key resolution in `orch.compose.yaml` after unit test failure.
   - Built `@lotus-orch/ui` with `react@19.3.1`, `vite@8.4.4`, and `@assistant-ui/react@0.15.42`, generating the 14 tools directly from `sow/orch.openapi.yaml`, enforcing client-side + server-side form validation, routing answers directly around LiteLLM (`sanitizeToolResultForModel`), framing Amazon DCV inside the conversation, and implementing operator customer view and 5-step customer exit.

4. **Verification & Handover (`S06`, `S12`, `S13`)**
   - Ran `npm run build`, `npm run verify:p01`, Vitest (`contracts-and-templates.test.ts`, `orch-api.test.ts`, `cli.test.ts`), and Playwright E2E (`standard-ui.spec.ts`) locally using test doubles for external AWS/Cognito/LiteLLM/Windmill endpoints.
   - Generated `PREAMBLE.md` (`H02`) from `package-lock.json` and completed `GUIDE.md` (`H06`).
   - Live AWS/Windmill/DCV acceptance (`P02`–`P09` and `A01`–`A36`) remains pending customer-supplied AWS accounts, Cognito pool, LiteLLM endpoint, Route 53 domain, and Lotus Git repository.


## 21 December 2026 — corrected implementation and verification

- Continued the existing working tree and retained the original SOW and ZIP files unchanged.
- Fixed twelve reproduced defects documented in the baseline audit, reworked durable workflow callbacks,
  added Cognito PKCE, responsive onboarding/operator interface with animated thinking feedback,
  guarded desktop/maintenance/removal states, and added a private teardown freeze transaction.
- Added an archive-derived P01 manifest and validation, Cognito delivery-template check, event UUID
  reconciliation, exact CLI refusal assertions, provider lock tests, delayed workflow and browser
  regression tests. Added operator identity checks before provisioning provider resources.
- Local results: application compilation and AWS Lambda bundle passed; all 20 supplied file hashes
  matched; 41 Vitest, 12 audit and 3 Playwright tests passed. OpenTofu formatting and validation
  passed without applying or destroying AWS infrastructure.
- One automated approval check interrupted a run over possible background telemetry. Local browser
  tests were explicitly confined to loopback fixtures and intercepted URLs, and the remaining local
  checks completed. No telemetry or cloud access was approved or performed.
- Evidence: `audit/Local-Verification.log`, `audit/Implementation-Status.md` and
  `audit/Orch-Local-Demo.webm`. `GUIDE.md` now documents local startup and cloud handover.
- Live preflight remains BLOCKED on ORCH_OPERATOR_TOKEN, ORCH_CUSTOMER1_AWS_ACCOUNT and
  ORCH_CUSTOMER2_AWS_ACCOUNT. Cognito email configuration, real external service verification,
  two-account customer journeys, DCV/TLS and all live acceptance criteria remain unverified.
  No real customer was invited and no cloud resources were created.
