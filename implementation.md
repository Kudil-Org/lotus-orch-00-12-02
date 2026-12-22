# Orch — final audit remediation and production release gates

Date: 21 December 2026. Scope: SOW 00/12/02, independent audit findings F01–F18 and previously identified CloudFormation/Docker issues. This is an implementation record, not a claim of live AWS acceptance. The original 20 supplier files under `sow/` are unchanged.

## 1. Audit findings and disposition

| Finding | Disposition | Implementation / remaining verification |
|---|---|---|
| F01 Gateway-generated non-Problem 401/429 | Implemented; AWS verification required | Regional REST API, native Cognito ID-token authorizer with both allowed client audiences, explicit 14 bearer and 2 callback routes, custom gateway Problem responses, stage-level throttle, immutable Lambda authorization/origin checks. CloudFront routes the `/prod` origin without changing public SOW paths. REST cutover must be planned, not applied blindly to an existing deployment. |
| F02 Durable journal unresolved mutations | Hardened; operator evidence gate retained | Separate journal connections, independent receipt then transactional acknowledgement, scoped Cognito invitation recovery (identity, time and group checks), positive SSM receipt search with bounded deadline, new-boot proof for uncertain reboot. Definitive rejected requests may be retried; uncertain requests must not be blindly duplicated. `scripts/reconcile-effect.sql` is a private, audited, exact-receipt procedure **only** after conclusive evidence of non-execution. Existing completed but unacknowledged receipts must be reconciled through the original operation; escalate unusual orphaned receipts. |
| F03 DCV certificate renewal | Audit assumption corrected; verification added | DCV supports reloading its certificate; do not introduce an unsolicited desktop restart. Update probes compare the actual TLS listener certificate fingerprint at 8443 with the on-disk certificate, then refresh the date. Run real update/renewal and browser certificate validation in an approved customer account. |
| F04 Unauthenticated browser-to-LiteLLM requests | Implemented; provider Cognito/CORS confirmation needed | Restored exactly the 16 SOW API operations (`/office/orch/*`) with no extra proxy route or `ORCH_LITELLM_SECRET_ARN`. Browser sends the Cognito ID token directly to the approved HTTPS LiteLLM endpoint with `redirect: 'error'`, capped `max_tokens: 1024`, secret detection, and no form-submit model call. Requires confirming Lotus LiteLLM accepts Cognito tokens and CloudFront CORS. |
| F05 Low throughput and delayed dispatch | Hardened; load and live Windmill verification required | Durable outbox, immediate bounded asynchronous Lambda invocation after commit plus one-minute EventBridge recovery, 16 dispatch leases with groups of four, bounded outbox batches, independent journal connections, queue metrics and alarms. Windmill (`orch_workflow_runner.flow.json`) interprets `x-orch-work-outcome` receipts against the pinned workflow template to select `next` / `poll` / `execute` / `retry` / `ask-again` / `stop` transitions and commits them via signed callback (`commitWorkflowTransition`), tested in `tests/integration/final-audit-regressions.test.ts`. Live Windmill 1.914.0 execution and load/latency remain unverified locally. |
| F06 Transient fact probes and stale certificates | Implemented; AWS verification required | Read-only probes retry within a five-minute/three-failure budget without resending mutators; checks and updates refresh certificate date; reboot requires new boot ID. |
| F07 Schema-incompatible installer version | Implemented and regression tested | Version validation bounded to 40 characters before ready state is stored. |
| F08 Misleading report during provisioning | Implemented and regression tested | Active CloudFormation create/update status returns `making` without a fabricated machine failure. |
| F09 Report/desktop request latency | Hardened; live p95/p99 required | Shared 15-second AWS read deadline, parallel independent EC2 and DLM reads, shorter transaction lock wait, no duplicate charge/mutation on timeouts. Existing AWS cross-account verification and signed desktop proof preserved. |
| F10 Hardcoded form names | Implemented and regression tested | Identify access and office choice forms by button and required field/choice contracts; use pinned form templates rather than specific IDs. |
| F11 Release hygiene and incomplete evidence | Release gate | Existing dirty worktree preserved, no commits, no credentials read or changed, no state deletion. Freeze an approved release SHA; securely store/protect OpenTofu state and historical backups; do not share state, `.env`, tokens, or raw logs. Rotate only if company security determines exposure. |
| F12 Secret request bypass | Implemented and regression tested | Remove only a narrowly scoped prohibition rather than discarding an entire sentence. Detect security keys, recovery phrases, MFA/2FA codes and disguised IDs; original safe supplier forms still pass. |
| F13 Retry allowance on continuation | Implemented and regression tested | Retry baseline reset per manually continued step; cumulative step-attempt ledger retained. Tested 3 initial failures, 3 new failures, eventual success. |
| F14 One-shot bootstrap / missing CLI dependency | Implemented; live Linux execution gate | Shared idempotent `scripts/prepare-backend.sh` used by cloud-init and private SSM repair; exact Docker 29.10.2 and Compose 5.8.1, persistent volume identity checks, no unpinned fallback; user data passed as base64. AWS CLI availability checked before provisioning; `@aws-sdk/client-lambda` is explicitly pinned (`3.1194.0`) in `packages/service/package.json` and bundled statically in `lambda.ts`. `bash -n scripts/prepare-backend.sh` passed in WSL Ubuntu 24.04; live EC2 Ubuntu execution with real package mirror and EBS volume remains pending. |
| F15 Assistant safety and usability | Implemented and browser-tested | Full generated bearer tool schema available, but write and desktop-token tools return explicit-control guidance rather than mutating autonomously. Onboarding forms and consent cards render in Assistant as well as Onboarding with preserved cross-tab form drafts (`formDraft`) and explicit submitted-form notice without leaking answers to the model. Account numbers (including formatted) and email removed from model-facing history; all completed `say` steps retained. |
| F16 Browser regression flake | Fixed; E2E updated for Assistant forms | Retry button optional after completion; wait for exact completion heading; `tests/e2e/demo.spec.ts` updated for inline Assistant form rendering and cross-tab draft preservation. |
| F17 Persistence, pool capacity and HA | Partially hardened; infrastructure/retention gates | Pool reuse; cap 3 transaction + 1 receipt connections per execution environment (12 reserved concurrency means up to 48 pool slots), bounded cleanup of expired desktop tokens only, one SQL join for operator customer list, metrics and alarms for backlog/EC2/Lambda. Supplied compose expressly calls for one private EC2 host with Postgres and ClickHouse; therefore multi-AZ HA is not established. Approve a recovery-time/point objective, backup/restore drill, retention of audit/idempotency/effects and capacity/load test before customer release. Do not expire unresolved receipts or idempotency keys without the agreed retention policy. |
| F18 Supplied customer cross-account IAM policy | Supplier approval gate, not silently modified | The original customer-access CloudFormation policy is supplier-owned and covered by P01. Request an approved revision to narrow scoped resource actions and IAM paths, use mandatory ownership tags wherever supported, and avoid `StringEqualsIfExists` on sensitive mutators when missing tags must deny. Test denial against unrelated instances/volumes/roles and validate CloudFormation/SSM/DLM required actions before republishing. Do not deploy a modified or unsigned supplied template. |

Earlier collision: `createOfficeStack` already uses a generation-specific `ClientRequestToken`, and the R04/G01 tests protect this. Earlier Docker fallback was already removed; the preparation script consolidates the strict pin and safe repeatability.

## 2. Verification commands (no cloud mutation)

Run from repository root in PowerShell:

```powershell
npm.cmd run build
npm.cmd run bundle:lambda --workspace=@lotus-orch/service
npm.cmd run verify:p01
npm.cmd test
npm.cmd run test:audit
npm.cmd run test:e2e
tofu -chdir=infra validate -no-color
```

Verified locally: 65 Vitest tests (including 15 audit regressions), 22 standalone audit probes, 4 browser E2E tests, all 20 original supplier hash checks, TypeScript/UI build, Lambda bundle, and `bash -n scripts/prepare-backend.sh` in WSL Ubuntu 24.04. OpenTofu CLI (`tofu validate`) is not installed in this environment, and the Linux host-prep script has not been executed against live EC2/EBS. These are controlled local tests, not evidence that Cognito, real AWS cross-account roles, Windmill, ClickHouse or DCV have been exercised in production. The UI build has a large-chunk advisory (~991 KB uncompressed, ~290 KB gzip); code-split later if live performance measurements justify it.

## 3. Required admin inputs and deployment sequence

- Short-lived provider deployment role for the supplied AWS account/region; rights to review/apply the approved OpenTofu plan for VPC/EC2/EBS/SSM, Lambda, REST API Gateway, EventBridge, CloudWatch alarms, scoped IAM roles/PassRole, S3, CloudFront, Route 53, Secrets Manager, and Cognito client/user-pool configuration. Do not grant blanket access to unrelated company resources.
- Existing Cognito User Pool, operator client, group and authenticated operator token; hosted portal client created by the approved plan. Confirm invitation email configuration and portal redirect/logout URLs.
- `ORCH_LITELLM_ENDPOINT`, `ORCH_LITELLM_MODEL` (configured against Lotus's HTTPS LiteLLM service accepting Cognito ID tokens and CloudFront CORS; no key embedded in Vite or Terraform). Set `TF_VAR_ops_alarm_topic_arn` to an existing operations SNS topic if approved; validate notification delivery.
- Route 53 hosted zone, confirmed external package/image registry access, pinned Docker and Compose packages in the approved Ubuntu repository or mirror, approved AWS CLI/tooling on deployment workstation, separate authorized customer test accounts and approval for costs.
- Review the OpenTofu plan with the admin. Existing HTTP-to-REST migration may change underlying endpoint and resource lifecycle; validate blue/green or maintenance-window cutover and rollback. The stable CloudFront public endpoint stays the intended public address. Do not use state backups as release artifacts; use approved encrypted remote state/locking and supported restore procedures.
- Build, bundle, verify P01 and all local tests; run matching live preflight; apply in test environment only after approval. Confirm cloud-init/SSM preparation succeeds and exact Docker/Compose and supplied 5 images run. Verify PostgreSQL migrations, Windmill imports/resume, ClickHouse delivery/outbox, Cognito invitation, model proxy auth, CloudWatch alarms, and no secret-bearing logs.
- Complete **P02–P09, A01–A36 and H01–H07** with required live evidence: two independent customer accounts, missing/expired/wrong-audience token 401, throttled 429 Problem JSON, cross-account owner isolation, declined consent no creation, replacement/retry after interrupted AWS call, resume, desktop actual TLS and token expiry, real update/reboot/check, failed and retried jobs, backups, removal, and provider teardown safety. Perform representative concurrent load, outage and recovery drills, database restore, and production security review. Record p50/p95/p99 latency, error rate, queue backlog, DB connections and recovery times; do not claim scale based on local mocks.
- Obtain sign-off on supplier IAM template, Windmill interpreter boundary, AI transport and recovery/retention policies. Only then promote release SHA and send the first customer invitation.

## 4. Private uncertain-effect operating procedure

Read the `external_effects` row (hash, scope, exact started_at, completion/ack flags) without exposing PII; find the exact originating action in operational records, AWS CloudTrail and service-specific resource/command checks. Wait for propagation and the action's maximum execution window. Mere absence of an AWS result, timeout or expired lease is **not** evidence of non-execution. For positive evidence, resume the original action and allow its saved receipt/reconciler to acknowledge it. For conclusive non-execution, a second authorized reviewer records a ticket/evidence ID, confirms the exact receipt and only then runs `scripts/reconcile-effect.sql` in the private Orch DB through approved SSM access. It takes the exclusive provider lock, requires an unresolved row older than one hour, records immutable recovery evidence and refuses mismatches. Retry only the intended original operation. Never manually clear completed, unknown or unrelated receipts or unfreeze teardown to force success.

## 5. Official technical references

- API Gateway native Cognito authorizer: https://docs.aws.amazon.com/apigateway/latest/developerguide/apigateway-enable-cognito-user-pool.html
- API Gateway gateway response customization: https://docs.aws.amazon.com/apigateway/latest/developerguide/api-gateway-gatewayResponse-definition.html
- Lambda Node.js runtime SDK: https://docs.aws.amazon.com/lambda/latest/dg/lambda-nodejs.html (`@aws-sdk/client-lambda` `3.1194.0` is pinned in `packages/service/package.json` and bundled directly in `dist-lambda/lambda.mjs`, with scheduled recovery fallback).
- DCV certificate handling: https://docs.aws.amazon.com/dcv/latest/adminguide/manage-cert.html
- IAM condition semantics: https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_elements_condition_operators.html

**Release decision: local code hardening is complete for the implemented findings. Production customer invitations remain gated on live AWS acceptance, supplier-owned changes/decisions, and operational verification.**


## 6. Unified Assistant AI Chat refactor (2026-12-22)

- D1/D9: one assistant-ui conversation for each role, with the customer progress rail and
  template-derived forms, consent, DCV desktop, report and removal controls in the thread.
- W31/W51/A12/A34: private typed text and form values stay in the browser/authorized Orch
  requests. Customer help uses canonical topic prompts instead of raw composer text; operator
  identity resolution and intent routing are local. No form value, name or email is passed to
  LiteLLM. This intentionally limits model free-text context to approved help topics.
- A24: arbitrary registered form templates use the same DynamicFormCard renderer; no per-form
  UI implementation required. Operator template registration and viewing are now inline.
- Writes: chat proposes review cards; a user click on the rendered control executes the
  generated OpenAPI operation, with the existing API idempotency rules. Model tool calls cannot
  perform POST or request the desktop token. AWS provisioning and script execution remain in Orch
  and Windmill; no infrastructure or supplier schema/template changes in this refactor.
- Test coverage: desktop/mobile single-thread flow, saved workflow restoration, thinking dots,
  inline consent, operator private identity matching, invitation/job confirmation boundaries,
  no raw personal data sent to the model, and newly registered form rendering.
- Scope: operator natural language uses local, bounded intent resolution rather than unrestricted
  model execution; only explicitly supported actions are available. Current model help is topic
  constrained. Workflow progress is durable via Orch, while the free-text conversation and last
  operator job reference are session-local. No live AWS acceptance claimed.


## 7. Conversation-first template intake (2026-12-22)

- The UI walks the fields of the versioned Form Template returned by `get_run` in order.
  Short questions, contextual quick replies and typed answers share one in-memory draft.
  Generic text, email, digits, choice and yes fields are supported, including optional fields.
- Answers are resolved locally, validated against the existing template and submitted only
  through its original form control; the existing backend validates again. The unmodified
  full form remains available for review/manual completion. A new valid template needs no
  UI code. Existing Workflow/Script Templates and the OpenAPI contract are unchanged.
- Clarification uses local template help and, when configured, the model receives only the
  current field definition (no chat history, draft answers, or tool access). The original
  question remains authoritative. An ambiguous/negative response cannot attest ownership,
  give AWS permissions or incur a charge. Explicit billing consent remains a separate click.
- Office sizing/location guidance uses only the available supplied menu, with explicit
  review. User descriptions are processed locally; the recommendations are starting points,
  not live AWS entitlement or workload-performance guarantees. Private inputs do not reach
  LiteLLM, and the demo uses no actual AWS provisioning.
- Operator invitation dialogue can request missing name/email locally, then wait for a
  human confirmation. Session drafts and conversation history are not made durable; the
  server's completed onboarding progress is durable as before.

## 8. Chronological response rendering and operator invitations (2026-12-22)

- Workflow prompts are appended to the same assistant-ui runtime history as genuine
  assistant messages; the next prompt can be included in the streamed reply. Guard
  the append against a concurrently starting user turn to prevent run cancellation.
- Cancellable presentation streaming reveals cumulative text chunks, renders thinking
  dots on the assistant message, and respects reduced motion. The upstream model call
  remains buffered for validated, privacy-preserving responses; no native SSE claim.
- Shared responsive chat lane, composer, scroll-to-bottom, and live inline cards keep
  workflow actions accessible without duplicating or reordering user messages.
- The operator can provide invitation details conversationally or edit a private card;
  only an explicit `Send invite` command or direct human form submission authorizes
  creation. Demo confirmation states that no email was sent. Ambiguous and repeated
  confirmations are tested; the production API, templates and AWS resources are unchanged.
- Regression coverage includes cumulative response frames and cancellation, message
  chronology, visible thinking/streaming, typed invitation details and confirmation,
  no creation on ambiguous input, duplicate confirmation, and unchanged PII boundary.
- Recorded local evidence: UI/full TypeScript build passed, 86 Vitest tests passed,
  22 audit probes passed, and all 20 supplied-file hashes matched (P01). The desktop
  chronology test passed after the append-race correction. The final expanded E2E
  run was blocked by the execution environment's external Visual Studio telemetry
  restriction; the mobile/operator browser regressions are not marked as passed.
  The local server returned HTTP 200 with the rebuilt UI asset at port 5182.

## 9. Ready desktop navigation and chat viewport regression (2026-12-22)

- Reproduced the post-send UI fault in the running browser: the assistant reply was
  above the viewport while the report/desktop at the bottom was shown. Replace the
  card-bottom auto-scroll with the latest-turn calculation (`chat-scroll.ts`) and
  retain live card layout while a reply streams. Protect focused manual form inputs
  from auto-scroll and prevent keyboard submit while the composer is locked.
- Add the persistent, ready-customer-only blue Open my office button. Expand and
  scroll to the single existing inline DCV iframe, preserve its launch URL across
  hide/reopen, and offer a separate explicit reconnect. Responsive frame height is
  based on the actual conversation viewport. The transcript remains mounted.
- Remove repetitive ready/progress notices and add mobile operator table labels and
  a role-specific composer placeholder; distinguish invitation quick confirmation
  from the confirmation form button.
- Browser evidence (existing offline demo, 5182): ready-customer chat by click and
  Enter, thinking and streaming, actual reply bounds inside viewport, office report,
  hide/reopen with unchanged launch URL, top-button iframe navigation, mobile and
  desktop widths 390 and 1280 without document overflow, no captured console errors.
  Operator: list, typed name/email invitation draft, ambiguous okay and cancellation,
  report lookup, restart confirmation and cancellation, no operator desktop control.
  No customer was invited and no real AWS changes were made in these browser checks.
- Added three pure scroll regression tests and Playwright assertions for the top
  button, preservation of launch URL and viewport intersection of the final reply.
  A clean onboarding UI rerun is not claimed: the existing demo was already ready,
  and starting a separate demo was rejected because of a detected unverified external
  telemetry connection. The broader browser suite remains pending in a safe runner.

## 10. Latest UI review — fixed chronological cards and office launch

- Replaced the moving `.live-chat-controls` footer with stable card IDs on actual
  assistant-ui messages. Form reviews, reports, operator tables and confirmations
  stay in their original chronological positions. Reports are fresh snapshots;
  completed forms and superseded write confirmations are read-only history.
- Open my office exists in the customer header but remains disabled until the
  authorized customer has a ready office, its matching run is finished, all steps
  are done, and the desktop step has completed. There is no automatic desktop
  token request on readiness. A plain-English ready message points to the button.
  This is the explicitly requested click-to-open interpretation of desktop delivery.
- The desktop frame opens inside the conversation; hiding it hides the entire
  message and office actions, retaining the frame for reopening. Reconnect is
  explicit. View office report and Leave & remove my office are available from the
  open desktop. Removal remains separately confirmed and cancellable before submission.
- Operators have a header Invite customer shortcut, collect name/email in chat,
  review a private card with registered workflow choices, and explicitly confirm.
  New reports/results append without replacing previous results; pending job cards
  retain their message identities. No autonomous writes or PII model exposure added.
- Added readiness-gate unit tests and updated desktop/mobile/operator Playwright
  regressions for disabled/ready states, hidden controls, report chronology, historical
  cards and manual/typed invitation review. Existing local demo browser checks confirmed
  ready notice without a desktop, explicit opening, desktop-only actions, fresh report
  followed by a backup reply below it, total hiding, reopening and operator invitation
  review/cancellation/report ordering. No real AWS resources or invitations were made.
- Full TypeScript/Vite build passed. The current automated regression run was blocked
  by an unapproved external Visual Studio telemetry attempt; no final Vitest, audit,
  P01 or full E2E pass is claimed for this revision. Fresh onboarding and real AWS/DCV,
  Cognito and live acceptance remain to be validated in an authorized clean runner.
  Conversation history is session-local; backend workflow progress remains durable.
