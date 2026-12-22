<!-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential. -->
# Orch implementation verification — SOW 00/12/02

**Review date:** 21 December 2026 (IST)  
**Release decision:** All 56 automated local checks passed. Live acceptance remains blocked. Do not invite a real customer until the live checks and invitation-delivery prerequisites have been completed.

## Scope and evidence

The original review, `Orch-SOW-Audit.md`, records the defects found at baseline
`f8cff6548be77729ab70a6befce393250a75608a`. Its failure counts are historical.
The corrected working tree remains in the existing repository, without an AWS
deployment, real invitation, Git commit or push. All 20 supplied files were directly
compared with the original ZIP, and their lengths and SHA-256 values are now
enforced by `scripts/verify-p01.mjs` and `scripts/sow-file-manifest.json`.

| Evidence | Description |
|---|---|
| `Local-Verification.log` | Final build, contract integrity, automated suites and OpenTofu validation output. |
| `orch-regressions.mjs` | 12 original defect reproductions (R01–R12). |
| `tests/integration/durable.test.ts` | Delayed callbacks, ownership, privacy, consent, recovery and maintenance. |
| `tests/integration/provider-safety.test.ts` | Teardown freeze, lock ordering, invitation config, outbox reconciliation and blocked state transitions. |
| `tests/integration/orch-api.test.ts`, `tests/unit/` | Contract, template, dual-customer lifecycle, CLI and role regression cases. |
| `tests/e2e/` | Browser flows including mobile, resume, form privacy, consent, desktop preview, removal, operator controls and PKCE redirect. |
| `Orch-Local-Demo.webm` | Recorded local browser walkthrough with synthetic infrastructure. |

## Final verification results

| Verification | Result |
|---|---|
| TypeScript, Vite production build, Lambda bundle | Passed |
| P01 original archive integrity and example/schema checks | 20/20 files matched |
| Vitest unit and integration tests | 41/41 passed |
| Original defect regression reproductions | 12/12 passed |
| Playwright browser tests | 3/3 passed |
| OpenTofu formatting and validate (no plan or apply) | Passed |
| Live preflight | Blocked — three missing environment inputs |

The first CLI assertion test surfaced a Windows Node/libuv shutdown failure even
though the correct refusal was emitted. This was corrected by allowing an orderly
process exit. The final build and Vitest run passed; the later audit and browser
stages were rerun with external host resolution disabled for local browser tests
after an automatic review blocked an unspecified external telemetry attempt.
No telemetry approval was requested or bypassed. All suites passed in their
final local runs. The Vite bundle still emits a size advisory; the npm environment
emits a legacy HTTP proxy warning and Node 24 warns about the experimental
TypeScript test transform. None was a failed test.

## Changes by subsystem

| Area | Corrective implementation |
|---|---|
| Workflow | Persisted execution progress, real exported Windmill suspension/resumption, signed delivery identifiers, no production in-process fallback, delayed checks and retry handling. |
| Provisioning | Explicit customer cost consent, unique DNS names, customer ownership checks, pending stack/SSM handling, guarded install, pinned template versions. |
| Identity | Immutable Cognito subject binding, exact role matching, public authorization-code/PKCE app client, operator validation before bring-up, invitation-template delivery check. |
| Desktop | Readiness, owner, session, machine and expiry checks; automatic in-thread viewer and reopen. |
| Maintenance and exit | Serialized working jobs, delayed restart/checks, confirmed stack deletion before DNS removal, access-stack region preserved, final report retained. |
| Data | PostgreSQL per-customer transactional coordination, database uniqueness, lifecycle freeze during destroy, outbox delivery and event-UUID reconciliation. |
| Privacy | Form values omitted from model tools, explicit user controls for writes, safe failure messages and no provider secrets in UI configuration. |
| UI | Responsive customer and operator views, visible animated thinking dots and workflow progress, dynamic form cards, reload/sign-out resume, consent and exit confirmations. |
| Deployment | Private backend, pinned images, generated credentials, CloudFront entry, OpenTofu, safe preflight, Windows launcher, stronger original-file validation. |

## Prerequisite matrix (SOW P01–P09)

| Case | Current evidence | Remaining live proof |
|---|---|---|
| P01 | Original archive hashes, schemas, supplied examples, parsed Compose/OpenAPI. | Keep the final verification log with the acceptance package. |
| P02 | Compose exact image/tag validation and private bootstrap verification script. | Pull actual images and record their digests. |
| P03 | Exported flow and deterministic callback/suspend/resume tests. | Import and run against real Windmill; prove ordered suspension/resumption. |
| P04 | Role assumption / identity logic and simulated ownership refusals. | Assume role and create actual customer stack. |
| P05 | SSM readiness logic and delayed-agent tests. | Time a fresh Ubuntu instance answering SSM. |
| P06 | First-install guard and output verification. | Execute supplied script on actual EC2 and show DCV build/session. |
| P07 | Embedded preview plus token guard regression. | Real cross-origin DCV viewer and external token verification. |
| P08 | DNS/installer code and report fields. | Issue a real trusted TLS certificate and inspect served DCV certificate. |
| P09 | Supplied links in forms and local rendering. | Follow actual Google and AWS supplier sign-up links. |

## Acceptance criteria coverage (A01–A36)

Each row identifies implementation/local evidence and the proof still required.
Local substitutes exercise application behavior. They do not establish live AWS,
Cognito, Windmill, LiteLLM or DCV behavior. **No A01–A36 criterion is signed off as
live-accepted in this review.** See the engineering acceptance plan for detailed
procedure, expected values and mandatory recordings.

| ID | Implementation/local evidence | Remaining proof |
|---|---|---|
| A01 | Local contract/route/malformed-input regression; 16 method/path pairs and 14 generated tools. | Exercise every contract response through hosted endpoint. |
| A02 | Bearer guards, role checks and exact group tests. | Hosted unauthorized Problem behavior and Cognito authentication. |
| A03 | OpenTofu validates; bring-up checks operator/account and seeds eight templates. | Clean provider apply, readiness, unchanged repeat. |
| A04 | Compose pinned-tag checks, bootstrap per-container checks. | Observe all six running containers and digests; mismatch refusal. |
| A05 | Eight supplied templates, schema failures and synthetic secret marker. | Repeat negative and positive cases on live service. |
| A06 | Invalid references and credential-request labels/help rejected. | Live negative registration responses. |
| A07 | Immutable fingerprint versions and pinned forms/scripts. | Confirm version isolation on an active live run. |
| A08 | Duplicate/in-flight invitation tests, immutable identity, existing Cognito email template gate. | Receive actual Cognito invitation with exact portal URL, temporary password and duplicate refusal. |
| A09 | Local demo sign-in path, hosted PKCE redirect and callback-state test. | Complete real first sign-in and observe Windmill start/welcome. |
| A10 | Dynamic in-thread form rendering and browser assertions. | Observe supplied questions in real hosted Standard UI. |
| A11 | Frontend/backend validation and unchanged state after invalid input. | Confirm eleven-digit account answer rejected with no state change live. |
| A12 | Form values excluded from model requests and sanitized tool results; blocked model writes. | Inspect redacted real LiteLLM request evidence. |
| A13 | Grant-stack link and role/identity logic. | Record manual customer stack creation and role assumption. |
| A14 | Wrong account and refusal/recovery tests. | Exercise actual incorrect account or denied grant. |
| A15 | R12 plus owner consent and decline tests. | Confirm no AWS stack after decline. |
| A16 | Delayed stack creation, agent readiness, persisted progress. | Wait for actual provision and verified SSM readiness. |
| A17 | R04 install-once guard and output checks. | Record real script order and installed DCV version. |
| A18 | Auto-opening in-thread desktop preview and mobile test. | Record actual cross-origin DCV and Chrome using trusted TLS. |
| A19 | Token subject/session/machine/expiry/readiness tests. | Cross-customer token attempt with two real machines. |
| A20 | Run completion, history and desktop reopening paths. | Ten unique ordered steps and real reopen following sign-in. |
| A21 | Waiting state, reload, sign-out/resume tests. | Resume across real PostgreSQL/Windmill sessions. |
| A22 | Cross-customer refusal and immutable Cognito subject test. | Verify two signed-in users and isolated live records. |
| A23 | R01 unique DNS names and dual-customer lifecycle. | Verify distinct live stacks, reports and DNS targets. |
| A24 | Added form/workflow without changing UI or service code in browser test. | Complete third live invitation using new template. |
| A25 | Care check, delayed/pending result handling and CLI. | Real 12-field check and CLI exit/result. |
| A26 | R06 concurrent job refusal, unique database constraint and care logic. | Competing real update/check/restart jobs. |
| A27 | Simulated new version/extra output result. | Execute newly registered script version on live machine. |
| A28 | Restart and post-restart inspection logic. | Observe actual reboot, address/session and healthy result. |
| A29 | Three-attempt continuation, pending commands do not consume attempts, recovery tests. | Force a real check failure then prove continuation without a duplicate machine. |
| A30 | R07/R08 installer version and date; backup-policy lookup. | Compare report to real AWS, DLM and installed versions. |
| A31 | Office owner checks, scoped role operation paths and no broad DLM policy search. | Review customer CloudTrail and supplied IAM wildcard scope with Lotus. |
| A32 | R09/R10 delayed delete and correct grant region; browser removal flow. | Record full live exit, manual access deletion and final report. |
| A33 | Repeated removal and preserved active office during pending operations. | Repeat live during pending and completed removal. |
| A34 | Contract validation, privacy tests, generated secrets and sanitized event/error paths. | Redacted review of full live logs, events, reports, cloud state and repository history. |
| A35 | Exact CLI refusal assertion, preliminary guards, exclusive SSM lifecycle freeze code and tests. | Verify exclusive PostgreSQL lock under concurrency, AWS guard marker, refused destroy and final clean destroy. |
| A36 | Original R01–R12 and additional adversarial automated cases. | Run three or more selected break attempts against final live revision and retain evidence. |

## Deployment blockers and limitations

The local preflight identified missing environment values by name only:

- `ORCH_OPERATOR_TOKEN` (fresh signed Cognito ID token from the configured operator client).
- `ORCH_CUSTOMER1_AWS_ACCOUNT`.
- `ORCH_CUSTOMER2_AWS_ACCOUNT`.

The two customer accounts must be different from each other and the provider account.
Configured values in the existing .env are not evidence that cloud credentials,
permissions, service versions, model accessibility or the DNS zone work. No secrets
were printed, no real email was sent, and no billable resources were provisioned.
Confirm Cognito invite delivery configuration with the generated portal link.
Validate real LiteLLM CORS/authorization without exposing any private key to the browser.
Confirm the provider-only SSM permission for the teardown gate and retain OpenTofu
state securely.

The original SOW ambiguities (engineering gaps log G-02–G-15) remain relevant.
The supplied customer access template and installer are unchanged. Desktop
machine binding uses the customer-scoped verifier query decision (G-04). Invitation
recovery after an ambiguous Cognito success/DB commit loss requires operator
reconciliation. Event outbox retries check the event UUID before inserting again;
a live network-loss scenario and actual ClickHouse guarantees are still to be verified.
A partly failed destroy leaves the lifecycle frozen; operator recovery requires
inspection of real provider state. Existing external Cognito user-pool settings are
preserved. Static OpenTofu validation does not prove AWS quota/permissions, bootstrap,
actual pinned image availability or the final live deployment.

## Demo and rerun

From the repository on Windows, double-click `Start-Orch-Demo.cmd` or use
`npm.cmd run build` followed by `npm.cmd run demo`.
Open http://127.0.0.1:5182. The video demonstrates the synthetic flow. For the final
local test suite use `npm.cmd run verify:local`. Use `npm.cmd run preflight` for
local deploy-readiness inputs. See `GUIDE.md` for the separate, billable cloud
deployment and acceptance procedure.
