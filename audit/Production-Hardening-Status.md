# Orch 00/12/02 – production hardening follow-up

**Release decision: local verification only; NO-GO for customer invitation until live acceptance.** This document supersedes the remediation estimates in `Orch-Remaining-Gaps.md`, not the SOW. Supplied SOW artifacts were preserved. No AWS deployment, customer invitation, or destruction was performed during this follow-up.

## Changes against the independent audit

| Gap | Implemented in the repository | Remaining verification or limitation |
|---|---|---|
| G01 | Durable generation-specific CloudFormation create request token; retransmit same attempt, distinct replacement attempt. | Actual replacement and lost-response tests on AWS. |
| G02 | Persistent external operation intent and receipt, reuse completed results, avoid blindly replaying unknown side effects; Windmill dispatch queued. | Real PostgreSQL crash/disconnect and AWS ambiguity drills. Unresolved Cognito/SSM/reboot operations require operator reconciliation; no general automated reconciliation CLI. |
| G03 | Validate signed terminal failure and persist it; independent scheduled recovery of stale working wakes, with waiting forms suspended. | Actual Windmill suspend, resume, cancellation and outage tests. |
| G04 | Stored stack identity and generation; refuse altered selection during unresolved cleanup, delete by verified immutable identity. | Live account/region drift, lost role access and failed deletion tests. |
| G05 | Narrow provider Route 53 change scope. | Supplied customer IAM permissions remain broad; obtain approved least-privilege template revision and negative CloudTrail evidence. |
| G06 | Fresh stack/instance verification before desktop issuance and verification, bind token to instance. | Real DCV connection, stopped/replaced instance and expired-token tests. |
| G07 | Strict typed, nonempty declared script result validation. | Confirm actual installer/check/update outputs conform. |
| G08 | Reject malformed/duplicate or contradictory terminal script output. | Real truncated/failed SSM command evidence. |
| G09 | Broaden secret request and authentication-code rejection. | Residual arbitrary secret-language detection limitations. |
| G10 | Guard permits finished office-free customers but rejects ready/unresolved work. | Live guarded teardown. |
| G11 | Separate infrastructure readiness from completed office installation/report state. | Live readiness and drift. |
| G12 | Validate callback before consuming the wake; failure and duplicate handling. | Real callback retry and transaction rollback drill. |
| G13 | Separate encrypted EBS data disk for Docker volumes; bootstrap requires mounted disk; avoid surprising AMI/user-data replacement. | Existing root-disk deployments require explicit migration. Single-AZ state is not HA; backup/restore drill and capacity planning pending. |
| G14 | Transaction-scoped advisory idempotency lock, persisted request results and client retry key reuse. | Real concurrent PostgreSQL/Lambda test; client key is not durable across page reload. |
| G15 | Durable leaving/failure state on early revoked access; explain restoration rather than falsely claim removal. | Revoked access and grant deletion evidence; authorized recovery if role cannot be restored. |
| G16 | Partial/failed office cleanup path and report fallback; prevent destructive overlap with uncertain active work. | Test real SSM cancellation, paid partial resources and lifecycle resume. |
| G17 | Maintenance script phase validation; unresolved SSM operation blocks conflicting maintenance/retry; cancellation best effort. | Supplier role permission and actual command terminal behavior. |
| G18 | Boot ID verification and fresh absolute certificate expiry via read-only SSM facts probe. | Reboot, certificate renewal and live DCV health scenarios. |
| G19 | Executable workflow ordering and expected form binding validation. | Desktop step indicates availability, not observed user connection; confirm acceptance interpretation and custom workflow. |
| G20 | Guarded teardown receipt with deployment lineage and hashed resource identity subset; explicit `bring-down --resume`. | Live partial destroy drill. Receipt is not a replacement for secure state storage. |
| G21 | No unpinned fallback; exact Docker/Compose package selector and bootstrap version assertion, plain user_data. | Approved version availability, AWS CLI signature, dependency pinning and immutable image digest proof on EC2. |
| G22 | Scheduled bounded outbox/dispatch work independent of customer requests; teardown checks unresolved queue and outbox. | EventBridge schedule may introduce up to a minute or more of dispatch latency. Actual backlog/throughput, alerts and recovery load tests pending. |
| G23 | Separate Windmill runtime token secret; bounded router credential cache refresh. | Verify rotation, interrupted bootstrap and first invocation. |
| G24 | Account-level public access block preflight with explicit failure; never disable global protection. | Supplier public-template hosting contract needs approved alternative when account/org policy prohibits it. |
| G25 | Retain Cognito JWT authorization, validate ID token and callback signature before expensive locking. | API Gateway-generated 401/429 response shape and internal callback extension require hosted contract validation. |
| G26 | No-store responses, bounded request size/SDK/DB timeouts, reserved concurrency and rate limits. | Customer listing still makes per-customer lookups; benchmark at expected load and decide bulk lookups/pagination and HA sizing. |
| G27 | Safer account and ownership checks; preserve supplied networking template. | Real default VPC, quotas, SCPs, SSM and duplicate IAM names preflight must be verified for supported accounts. |
| G28 | Reject malformed Windmill references; durable dispatch and suspended-work recovery. | Verify actual Windmill version, API suspend/resume, LiteLLM model and network path. |
| G29 | Detect recognizable pasted secrets, redact selected identifiers before model, strict output and failure filtering. | No pattern-based DLP can guarantee detection of arbitrary secrets; inspect live model payloads. |
| G30 | Per-instance DCV verifier proof derived from server secret, not supplied to viewer. | Lotus approval and real verifier integration; previously installed machines need reconfiguration and proof rotation plan. |
| G31 | Separate Onboarding and Assistant screens, numbered progress rail, next action guidance, thinking dots, explicit action/outcome and retained chat on screen switch. | Conversation history not durable across page reload; current browser end-to-end run blocked by environment. |
| G32 | Optional field handling, bounded regex/input validation and service/UI parity. | Test real custom templates and boundary inputs. |
| G33 | Do not modify supplier installer files without approval. | Obtain approved DCV archive verification, cert renewal/reload and version policy. |
| G34 | Secrets, state and backups remain ignored; handover guard guidance. | Existing secret-bearing state backup remains local; secure remote state/storage, authorized backup review and rotation if exposed. |
| G35 | Regression probes included in standard audit command; recovery tests and updated E2E specs; live preflight and acceptance checklist. | Mandatory live P01–P09/A01–A36/H01–H07 evidence, recordings and final deployment clearance are outstanding. |

## Verification and rollout

- Latest completed checks: application build, **47/47 Vitest tests**, **22/22 audit regressions** (all ten previously failing independent probes now pass), and Lambda bundle generation. Earlier checks in this hardening pass also validated the 20 supplied-file hashes/schemas and OpenTofu configuration. The last chained command did not produce a completed P01/OpenTofu/preflight result after the security interruption, so do not count it as a new successful full pipeline run.
- Commands and actual outputs: `audit/Production-Verification.log`. The local suite is not evidence of successful AWS service integration. `npm.cmd run verify:local` includes the browser suite; the latest browser suite and interactive API demonstration were blocked by the execution environment's external-telemetry review. No bypass was attempted. WSL Docker access was denied, so PostgreSQL/ClickHouse integration was not exercised against actual containers.
- Run the updated local UI using `Start-Orch-Demo.cmd` or `npm.cmd run build` then `npm.cmd run demo` from the repository, with synthetic data only. Use Onboarding for form submissions; Assistant explains the current step. Neither screen sends real invitations in simulation.
- Before any production apply, review OpenTofu plan, verify pinned artifacts and account policies, back up the existing backend/state and migrate if replacing a root-disk deployment. Never attach a fresh empty data disk and assume existing data was preserved. Test a restore before release; establish monitoring for dispatch lag, database saturation, and unresolved operations. Keep secure state/backup outside handover bundles.
- Use the live-acceptance sequence in `GUIDE.md` with an authorized provider account and two distinct test customer accounts. Require real Cognito invite, cross-account provisioning, verified DCV, model/chat, maintenance, recovery and cleanup evidence. Do not initiate real-customer onboarding until the supplier decisions above and acceptance gates are cleared.
