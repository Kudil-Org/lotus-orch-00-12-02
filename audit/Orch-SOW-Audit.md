<!-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential. -->
# Orch implementation audit · SOW 00/12/02

**Historical baseline audit.** See `Implementation-Status.md` and `Local-Verification.log` for the corrected implementation and final local verification.

**Decision on 20 December 2026 — Hold handover and real-customer onboarding.** The most urgent defects affect desktop isolation, consent, workflow progress and removal. A customer can start paying for a stack while the run stays stuck. A later removal can be reported complete before the stack is gone.

**Baseline** — Lotus SOW dated 18 December 2026, 47 pages, and its ZIP. Both local PDF copies have the same SHA-256. All 20 supporting files in `sow/` match the ZIP byte for byte. Code reviewed at `f8cff6548be77729ab70a6befce393250a75608a` on main. The only pre-existing tracked change was CLI TypeScript build metadata. Source locations below refer to that revision. The engineering traceability matrix and decisions log provide labels for preflight, handover and unresolved questions. The supplied SOW and contracts govern.

## Evidence and limits

| Check | Result | What it establishes |
|---|---|---|
| Package compilation, Vite production build and Lambda bundle | Passed | Shared, service, CLI and UI compiled on Node 24.16.0. Bundled Lambda handler imported. Node 22 on Lambda remains untested. |
| Supplied examples and contract inventory | Passed locally | P01 script validated the eight templates and example report, compiled the event schema and parsed OpenAPI and Compose. All 16 method/path pairs appear in infrastructure. UI generation produced 14 bearer tools. These checks do not validate every HTTP response or CloudFormation deployment. |
| OpenTofu 1.13.12 | Valid with warning | Provider warned about base64 in `user_data` at `infra/backend_ec2.tf:60`. Formatting check flagged `infra/api_lambda.tf`. No apply or destroy. |
| Existing Vitest and Playwright | 9/9 and 1/1 passed | Real application logic against local substitutes. Browser test pasted a test token and checked an iframe element. No real Cognito sign-in or DCV session was tested. |
| Additional offline regression checks | **11 failed, 1 passed** | Targeted failure cases detailed below. This is a deliberately selected set, not a percentage of SOW completion. |
| Live acceptance | **0 of 36 verified in this audit** | No live cloud operations, invitations, model calls, customer stack changes or teardown. No complete live evidence package found in the reviewed project. |

The existing suite assumes immediate stack creation, deletion, SSM success and reboot. Its Windmill client counts starts and resumes but does not execute the exported flow. See `tests/helpers/in-memory-harness.ts:353–400,420–489,550–562`. The browser test uses local API and model servers (`tests/e2e/standard-ui.spec.ts:15–97,139–149`). The live script ends after preflight and deployment (`scripts/run-live-acceptance.mjs:22–38`). Running it would create resources.

## Release blockers

Locations use `service` for `packages/service/src`, `ui` for `packages/ui/src`, `cli` for `packages/cli/src`, and `shared` for `packages/shared/src`. “Core” means `service/core/orch-service.ts`. R numbers refer to the separate offline test file.

### 1. Two customers can share one DNS name · R01 · SOW pp. 28–31

Core 799–801 uses the first eight hex digits of a UUIDv7. In `shared/uuid.ts:7–17` they are the high 32 bits of a millisecond timestamp. Each 65.536-second bucket therefore yields one name. The second Route 53 UPSERT can redirect the first name (`service/aws/gateway.ts:254–273`). Two different customer GUIDs and two stacks produced **one DNS record** in the test. This proves a name collision. Cross-customer desktop access was not demonstrated.

Use a full GUID or a persisted unique random label, enforce uniqueness in PostgreSQL, and check ownership on updates and deletion. Verify simultaneous invitations, two distinct DNS targets and continued access to the first office after removing the second. Check existing mappings before changing any deployed names.

### 2. Windmill does not control the run · R02–R03 · pp. 18, 25–26, 39

Core 412–457 saves run state before dispatch, ignores a failed start and advances the same workflow locally even on success. The only module in `windmill/orch_workflow_runner.flow.json` returns a resume URL as output and exits. It has no subsequent suspend/resume module. It sleeps for a minute on automatic AWS steps and reports success without checking AWS. No production path populates the resume URL initialized at Core 408. Core 1215–1218 ignores resume errors. Four form submissions produced zero resume calls. A failed start still reached consent.

Core 1305–1404 verifies the signature but accepts any step in the run without checking transition order or duplicates. A delayed callback can move the run backwards. A failed callback always records stop. Local execution also omits the desktop attempt and records several fixed 1 ms durations.

Make one Windmill flow own progress, waits and retries. Persist a resumable job reference, confirm suspension before accepting input, resume exactly once and reject stale results. Return the contracted dependency failure without committing partial business state. Prove a worker restart, delayed callback, duplicate callback and long customer absence.

### 3. Provisioning and maintenance can stall · R04–R06 · pp. 26, 28–32

- Core 803–922 checks the stack, SSM readiness and first command once each. An incomplete result returns without scheduling another check or keeping the install command ID. A separate delayed-stack probe stayed working after three reads and continuation, with zero SSM sends. Continuation correctly ignores a working run, so it cannot rescue this case.
- A failed install leaves the office installing. Core 812–843 can skip a replacement, then 860–896 constructs a fresh object with no install marker. The same machine received the installer twice. Failed creation can also leave a making record that suppresses the next create. Track stack identity and install command by machine, confirm deletion and DNS cleanup before replacement, and never resend a pending or completed first script.
- Core 1003–1046 sends **three** checks when the first is merely pending. Core 1580–1606 checks immediately after reboot and stores a pending maintenance command. Core 1636–1647 only reads the job. A second probe returned working after five reads with only one SSM result lookup. The CLI polls cached state for up to 30 minutes (`cli/commands/operations.ts:37–49`).
- Core 1524–1548 tests then inserts. Two concurrent starts were both accepted locally. `service/db/schema.sql:106–120` lacks a unique constraint on working jobs per customer. The existing test pre-inserts an active job, bypassing the race.

Persist each AWS operation and its deadline. Have Windmill recheck at most once per minute, distinguishing pending, transient lookup errors and terminal failure. Wait for reboot recovery, SSM and the desktop. Enforce one working job atomically and coordinate with removal. Reserve idempotency keys before side effects. Core 148–184 currently saves them afterwards.

### 4. Removal and teardown can report success too soon · R09–R10 · pp. 32–34, 38, 44

`service/aws/gateway.ts:245–252` sends DeleteStack. Core 1738–1754 immediately marks the office removed and deletes DNS. A simulated DELETE_IN_PROGRESS made the active-office guard return false. The access stack is created in the provider Region (Core 1109–1120), but removal links to the machine Region (1760–1769). A Mumbai grant and Ireland machine produced an Ireland deletion link.

Core 1707–1714 writes left, gone and removed before observing those facts. The gateway converts every STS exception into a negative access check (187–190). Core 1761–1790 can interpret a network outage as confirmed revocation. Preserve the original snapshot. Finalize exit only after positive deletion evidence, DNS removal and confirmed loss of access. Store the grant Region separately. Resolve final-report semantics with Lotus under G-06.

`cli/commands/bring-down.ts:6–50` trusts any supplied endpoint and the returned customer list before destroying the local infrastructure target. Customer tokens see only that customer's records. Require verified operator scope, bind the check to the actual deployment and block teardown during incomplete or uncertain removal. Recheck atomically before destruction. Include outstanding customer lifecycle resources in the cleanup inventory.

### 5. Customer identity and consent need enforcement · pp. 24–27, 31–33

Core 353–360 can replace an existing Cognito subject by matching email. The caller model in `service/auth/cognito.ts:64–73` does not preserve verified-email status. Bind to the invitation's immutable subject. Any first-time email binding should require a verified claim, an unbound pending invitation and an atomic update.

The manual forms and confirmation cards send data directly. However, `ui/App.tsx:246–252,272–294` exposes the full generated tool set even during automatic acknowledgements. `ui/lib/litellm.ts:87–104` and `ui/lib/orch-client.ts:166–184` dispatch model arguments without an independent user confirmation. A model-provided yes can invoke provisioning or removal. Keep all 14 contract tools, route sensitive requests through an explicit customer decision tied to the current step, and keep acknowledgements read-only. R12 confirms a direct no correctly waits.

### 6. Reports can fail validation or misstate facts · R07–R08 · pp. 23–24, 30, 33–34

- `service/store/postgres-store.ts:584` slices a JavaScript Date as text. With the installed pg DATE parser, 2027-03-18 became “Thu Mar 18”. The supplied report validator rejected it. This also blocks the mandatory last-report step. Read the SQL date as ISO calendar text and test a real PostgreSQL round trip.
- Core 883–934 runs pinned commands but looks up the newest script version afterwards. The test ran v1 and reported v2. It also supplies default Ubuntu and DCV versions when output is absent. Store the GUID, version and fingerprint with each pinned template and require observed installation values.
- `service/aws/gateway.ts:382–464` treats lost access as removal, a running instance as ready, and a loosely matched backup policy as 24 hours and seven copies. It discards the stack's BackupPolicy output and can list unrelated policies. Fetch the exact policy and inspect its actual schedule, retention and targets. Verify disk, size and launch time from AWS. Surface drift or unknown state without inventing compliance.
- `service/core/report-builder.ts:60–125` assumes access from a supplied account number before inspection, inserts a synthetic welcome step for unstarted runs and omits run failure from the failure field. Core 1488–1497 skips the check until an office Region and stack name exist. Test a rejected access check, a custom workflow and a failed run.

## Other required corrections

| Area | Evidence and consequence | Required correction |
|---|---|---|
| Bring-up and versions, pp. 11–18 | `infra/backend_ec2.tf:60–86` encodes a script in the plain user-data field and falls back to unpinned Docker packages. `cli/commands/bring-up.ts:189–225` ignores cloud-init failure, can exit the readiness loop without a healthy pair, uses a fixed bootstrap password and inspects three distinct image references separately from the six running containers. | Fix the provider warning, require pinned versions, wait for SSM and cloud-init success, rotate bootstrap credentials, fail on any unhealthy or missing replica and match each running container to its tag and digest. Repeat from clean and existing deployments. |
| Fixed interface and errors, pp. 7–9, 35–39 | `infra/api_lambda.tf:103–180` defines the HTTP API and JWT authorizer. `infra/ui_hosting.tf:38–96` exposes a second CloudFront path and maps 404 to HTML 200 at distribution level. Gateway rejections occur before the router. `service/http/router.ts:145–183` misses the 63-character StepReport ID cap. Core 1314–1318 returns 404 for an unknown signed run, absent from the contract at `sow/orch.openapi.yaml:921–945`. The local test explicitly expects 404. | Verify one supported entry and preserve API status, media type and Problem body at the public edge. Isolate UI error handling. Generate request and response checks for all operations. Resolve the undocumented callback outcome with Lotus. |
| Invitation and hosted login, pp. 24–25 | `cli/commands/bring-up.ts:151–160` omits the hosted domain. `ui/App.tsx:391–455` guesses it from a pool ID and exposes manual token input. `service/aws/gateway.ts:130–151` sends the page URL as Cognito metadata. No invitation rendering or callback verification is shown. Core 273–306 invites before inserting the customer. | Validate the actual domain, redirect and invitation customization. Restrict token-paste mode to local tests. Make invitation recovery safe after database or Cognito failure. Record an actual invitation-to-first-login journey. |
| Conversation and desktop, pp. 19, 25–31 | `ui/App.tsx:95–106,345–357,460–508` displays completed say-step names instead of their supplied words. Forms and desktop are siblings of the thread. Core 545–563 marks the desktop step done without opening it. Generated desktop calls discard the UI token when sanitizing the model response. | Render the prescribed messages and cards inside assistant-ui. Pass launch results privately to the viewer on the desktop step and chat request. Show progress and recovery after asynchronous completion. Test fresh login, Chrome in DCV, expired token and off-origin framing. |
| Token binding, pp. 30–31 | Core 1434–1469 accepts missing customer context, ignores the stored hostname and emits success before office readiness. The optional customer query in `service/http/router.ts:133–137` is outside the supplied callback description. | Resolve G-04 with Lotus. Require trusted desktop binding, fail closed on missing or stale context, and emit the actual outcome. Prove two real desktops reject each other's tokens. |
| Templates, pp. 19–24 | `shared/validators.ts:151–164` skips help and introductory text. R11 registered an explicit password request in help. Core 775–777 looks up a fixed step ID and silently defaults size and Region. Core 476–505 and 1233–1244 can skip consent or actual execution for a custom non-provision step. | Inspect all displayed prompts with negative and benign tests. Resolve answers through the pinned step/form association. Reject missing choices. Test renamed steps and consent on other valid kinds. |
| Privacy and model traffic, pp. 17, 26–27, 34–35 | `ui/lib/orch-client.ts:90–127` retains office size and Region in customer tool results and returns most other records unchanged. These include selected form values. `service/aws/gateway.ts:187–190`, Core 616–644 and `service/http/router.ts:376–391` propagate raw errors. `scripts/local-demo.mjs:366–377` includes a personal email and prints synthetic login tokens. | Allowlist model-visible fields for every tool. Assert a nonempty captured model exchange including follow-up calls and all sensitive answer fields. Redact AWS identifiers and backend details before persistence, responses and logs. Remove personal identifiers and token output from demo code. |
| Events and consistency, pp. 25–26, 32, 35, 39 | `service/events/clickhouse.ts:83–97` inserts into unqualified events. Bring-up creates it in orch. The runtime URL supplies no database. Core 1548–1556 and 1625–1630 can finish jobs without job.done. A sink error after success can turn a successful job into a failure. | Explicitly target orch.events and test the actual database. Commit state and pending events together in PostgreSQL, deliver each once with recovery and check all nine event names, customer GUIDs and payloads. |
| Generated tools and UI integration, pp. 26–27 | `shared/openapi-tools.ts:54–79` resolves only internal component schemas. The generated register tool still references three external JSON files. The browser test returns canned text and never exercises a tool call. | Bundle referenced schemas into model-ready definitions and validate them with the configured endpoint. Exercise an actual tool round trip, handling model errors visibly. |
| Customer authority, pp. 27–29 | The unchanged supplied `sow/customer-access.cloudformation.yaml:54–72,95–124` grants broader resource scope than the prose implies. The service's backup discovery also scans beyond an exact stack output. | Separate the supplied-policy decision G-03 from implementation fixes. Obtain an approved scope, limit reads to resources owned by this stack and verify the actual footprint with CloudTrail. |

## Acceptance matrix

Every row still needs live evidence under SOW pp. 39–44. **Gap** means a concrete implementation or coverage issue. **Local** means positive local evidence for at least part of the criterion. **Live** means the decisive behavior depends on external systems. A row's label is the dominant finding.

| Test | Review | Evidence or next validation |
|---|---|---|
| A01 | Gap | All 16 routes present. Validate schemas, callback limits, error statuses and bodies through the public endpoint. |
| A02 | Gap | 14 local bearer guards pass. Verify the hosted 401 Problem response and single entry. |
| A03 | Gap | Correct bootstrap warning and health gates. Prove clean bring-up and unchanged repeat with eight templates. |
| A04 | Gap | Verify six running container identities, tags and digests and a deliberately mismatched tag refusal. |
| A05 | Local | Supplied templates, malformed examples and synthetic secret marker covered. Add missing steps property case. |
| A06 | Gap | Missing reference and password label refused. Help text accepted in R11. |
| A07 | Local | v1 form retained after v2. R07 shows installer version evidence needs correction. |
| A08 | Gap | Repeat invitation tested locally. Verify actual Cognito message, link and duplicate behavior. |
| A09 | Gap | Real login, Windmill start and correct welcome text remain open. |
| A10 | Local | Dynamic title and link rendered. Verify exact questions inside the thread. |
| A11 | Local | Eleven digits refused by page and service. Confirm persistence stays unchanged. |
| A12 | Gap | Test checks two markers, permits an empty capture and misses follow-up tool results. |
| A13 | Live | Record manual access-stack creation, trust and identity check in account one. |
| A14 | Local | Wrong synthetic account returns to grant form. Verify real refusal and safe error text. |
| A15 | Local | R12 confirms no stack after decline. Also verify independent consent on the model path. |
| A16 | Gap | Delayed stack remains working without a scheduled recheck. |
| A17 | Gap | R04 duplicates first install. Obtain SSM command order and actual DCV build. |
| A18 | Gap | Extra click and iframe visibility only. Record inline DCV with valid TLS and Chrome. |
| A19 | Gap | Hash and 10-minute TTL exist. Verify machine binding, expiry and frame restrictions in two desktops. |
| A20 | Gap | Local ten-step result. Verify ordered, unique history and chat-triggered reopening after sign-in. |
| A21 | Local | Waiting state stored. Prove sign-out, new session and resume through Windmill and PostgreSQL. |
| A22 | Gap | Local cross-record refusals pass. Resolve email rebinding and public 404 handling. |
| A23 | Gap | R01 produced one DNS entry for two offices. Compare both live reports and connection targets. |
| A24 | Local | Browser completed a new single-form workflow. Add renamed choice step and nonstandard ordering. |
| A25 | Gap | Immediate synthetic check returns 12 fields. Delayed job completion and CLI exit need proof. |
| A26 | Gap | R06 admits concurrent starts. The existing test inserts an update job directly. Exercise a real update. |
| A27 | Local | A synthetic flag adds output 13. Execute the new script on a machine and verify the extra value. |
| A28 | Gap | Reboot is followed immediately by a check. Verify address, session and post-reboot health. |
| A29 | Gap | Synthetic terminal failure recovery passes. Pending SSM results consume retries in R05. |
| A30 | Gap | R07 and R08 show wrong installer version and invalid date. Compare to actual DLM policy. |
| A31 | Gap | Remove broad policy lookup and verify office-only actions in customer CloudTrail. |
| A32 | Gap | R09 and R10 show premature deletion and wrong Region. Record full customer exit. |
| A33 | Local | Repeat exit works on the instant-delete path. Repeat during delayed removal and after sign-out. |
| A34 | Gap | Default credential literal, demo token logging and raw error paths need correction. Limited pattern scan found a synthetic key fixture. No full-history secret clearance claimed. |
| A35 | Gap | Local active guard works on a ready office. Prove operator scope, pending deletion refusal and clean destroy. |
| A36 | Local | Existing X01–X03 and added checks provide candidates. Execute at least three adverse cases live. |

## Handover and repair order

1. **Protect customers first.** Fix DNS ownership, identity binding, explicit decisions, token binding, exit and teardown guards. Resolve G-03, G-04 and G-06 before live customer trials.
2. **Make progress durable.** Give Windmill sole control and persist AWS operations, attempt identities, event delivery and concurrency guards. Test pending responses, retries, restart and lost dependencies.
3. **Verify actual resources.** Fix bootstrap and hosted login, real pg dates, exact backup inspection, release versions and API errors. Validate the conversation against the real model, then run two isolated customer accounts and a third custom-workflow identity.
4. **Collect evidence.** P01 has local evidence. P02–P09 lack verified live proof here for images, Windmill suspension, cross-account creation, SSM readiness, installation, framing, TLS and supplier sign-up. Preserve the original pre-start status and record any later checks with their real dates.

| Item | Handover status |
|---|---|
| H01 | Lockfiles and exported flow present. No frozen release designation verified. Confirm ownership, full secret review and cleaned working tree. |
| H02 | Preamble present. Include archive 2.8.1 and random 3.9.1 providers from the lockfile and the flow's windmill-client dependency with version and license. Resolve placeholder workspace entries. |
| H03 | Missing complete automated results and recordings of A13, A18 and A32 in the project. |
| H04 | No retained live six-container image, tag and digest output found. |
| H05 | No verified customer-one ready or customer-two left reports found. Supplied example is a fixture. |
| H06 | GUIDE.md covers all four topics. Correct unproven guarantees, document the hosted sign-in inputs and add exact live steps, expected results and evidence locations. |
| H07 | AI_LOG.md exists and identifies live testing as pending. Reconcile its claims about suspension and polling with the implementation. |

Before handover, verify developer-account cleanup independently and resolve retention of backups with Lotus. No cleanup of live resources was performed in this audit.

## Reproducing the offline findings

From the repository root after building with the locked dependencies, run the following on Node 24.16.0. The last command is standalone and deliberately outside existing test discovery. It exits nonzero while defects remain. Its Windmill checks examine the service boundary. A real engine and account are still required to prove suspension and resumption.

```powershell
npm.cmd run verify:p01
npm.cmd test
npm.cmd run test:e2e -- --output=test-results/audit
node --experimental-transform-types --test --test-reporter=spec audit/orch-regressions.mjs
```

The review used package-specific TypeScript builds with separate build-info output to preserve the existing working tree, followed by the UI production build and Lambda bundle. Two repeated audit runs produced the same eleven failed assertions and one passing control. R08 uses the installed pg type parser and real mapping code with a synthetic query row. Other tests use the existing local harness. The delayed-stack and five-job-read observations were additional one-off probes.

AWS references for the implementation review include [DeleteStack completion semantics](https://docs.aws.amazon.com/AWSCloudFormation/latest/APIReference/API_DeleteStack.html), [SSM command visibility](https://docs.aws.amazon.com/cli/latest/reference/ssm/get-command-invocation.html), [HTTP API JWT rejections](https://docs.aws.amazon.com/apigateway/latest/developerguide/http-api-troubleshooting-jwt.html) and [Cognito invitation metadata](https://docs.aws.amazon.com/cognito-user-identity-pools/latest/APIReference/API_AdminCreateUser.html).
