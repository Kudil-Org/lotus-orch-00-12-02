// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { createHmac } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  CustomerRecord,
  DesktopToken,
  OfficeJob,
  OfficeReport,
  Removal,
  RunRecord,
  ScriptTemplate,
} from '@lotus-orch/shared';
import { createOrchHttpServer } from '../../packages/service/dist/index.js';
import { createTestHarness, makeTestJwt } from '../helpers/in-memory-harness.js';

describe('Orch HTTP API & full lifecycle acceptance suite (A01-A36, X01-X03)', () => {
  const servers: Array<{ close: () => void }> = [];

  afterEach(() => {
    while (servers.length > 0) {
      servers.pop()?.close();
    }
  });

  async function startServer() {
    const h = createTestHarness();
    const server = createOrchHttpServer(h.router);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const base = `http://127.0.0.1:${port}`;
    return { ...h, base };
  }

  it('enforces A01-A02 (all 16 operations, malformed invalid-request, 14 bearer guards, X01 HMAC guard)', async () => {
    const { base, auth } = await startServer();
    const opJwt = makeTestJwt({ sub: 'op-1', email: 'op@lotus.test', groups: ['orch-operators'] });
    const fakeUuid = '0193e7a4-5c31-7b62-9f14-3b4c5d6e7f80';

    // A02: all 14 bearer endpoints reject missing token with 401 not-signed-in
    const bearerCalls: Array<[string, string, unknown?]> = [
      ['POST', '/office/orch/templates', {}],
      ['GET', '/office/orch/templates'],
      ['GET', `/office/orch/templates/${fakeUuid}`],
      ['POST', '/office/orch/customers', {}],
      ['GET', '/office/orch/customers'],
      ['GET', `/office/orch/customers/${fakeUuid}`],
      ['GET', `/office/orch/customers/${fakeUuid}/run`],
      ['POST', `/office/orch/customers/${fakeUuid}/run/answers`, {}],
      ['POST', `/office/orch/customers/${fakeUuid}/run/continuation`],
      ['GET', `/office/orch/customers/${fakeUuid}/desktop`],
      ['GET', `/office/orch/customers/${fakeUuid}/report`],
      ['POST', `/office/orch/customers/${fakeUuid}/jobs`, {}],
      ['GET', `/office/orch/customers/${fakeUuid}/jobs/${fakeUuid}`],
      ['POST', `/office/orch/customers/${fakeUuid}/removal`, { yes: true }],
    ];
    for (const [method, path, body] of bearerCalls) {
      const r = await fetch(`${base}${path}`, {
        method,
        headers: body ? { 'content-type': 'application/json' } : {},
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      expect(r.status).toBe(401);
      const p = (await r.json()) as { type: string };
      expect(p.type).toBe('not-signed-in');
    }

    // A01: schema-breaking requests yield 400 invalid-request
    const badCreate = await fetch(`${base}/office/orch/customers`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opJwt}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'key-invalid-req-1',
      },
      body: JSON.stringify({ name: '', email: 'not-an-email', workflow: 'cloud-office' }),
    });
    expect(badCreate.status).toBe(400);
    expect(((await badCreate.json()) as { type: string }).type).toBe('invalid-request');

    // A01: unknown path returns 404 (no extra surface)
    const unknown = await fetch(`${base}/office/orch/extra`, {
      headers: { Authorization: `Bearer ${opJwt}` },
    });
    expect(unknown.status).toBe(404);

    // X01: invalid Windmill HMAC signature yields 401 signature-refused
    const stepBody = JSON.stringify({
      customer_guid: fakeUuid,
      step: 'welcome',
      status: 'done',
      reports: {},
      failure: null,
    });
    const badSig = await fetch(`${base}/office/orch/step-results`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Orch-Signature': '0'.repeat(64),
      },
      body: stepBody,
    });
    expect(badSig.status).toBe(401);
    expect(((await badSig.json()) as { type: string }).type).toBe('signature-refused');

    // Valid HMAC format check passes auth and rejects an unknown run with the declared 400 Problem
    const goodSig = createHmac('sha256', auth.hmacSecret).update(stepBody, 'utf8').digest('hex');
    const signedMissing = await fetch(`${base}/office/orch/step-results`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Orch-Signature': goodSig },
      body: stepBody,
    });
    expect(signedMissing.status).toBe(400);
    expect(((await signedMissing.json()) as { type: string }).type).toBe('invalid-request');
  });

  it('executes full dual-customer lifecycle, care jobs, recovery, exit, teardown guard, and privacy audit (A08-A36)', async () => {
    const { base, service, aws, events, seedAllEightTemplates, store } = await startServer();
    const opCaller = { sub: 'op-1', email: 'op@lotus.test', role: 'operator' as const };
    const opJwt = makeTestJwt({ sub: 'op-1', email: 'op@lotus.test', groups: ['orch-operators'] });
    await seedAllEightTemplates(opCaller);

    const req = async <T>(
      method: string,
      path: string,
      jwt: string,
      body?: unknown,
      idempKey?: string,
    ): Promise<{ status: number; data: T }> => {
      const headers: Record<string, string> = { Authorization: `Bearer ${jwt}` };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (idempKey) headers['Idempotency-Key'] = idempKey;
      const res = await fetch(`${base}${path}`, {
        method,
        headers,
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: res.status, data: (await res.json()) as T };
    };

    // A08 + X02: Invite Customer 1, replay idempotently, reject duplicate email
    const c1Create = await req<CustomerRecord>(
      'POST',
      '/office/orch/customers',
      opJwt,
      { name: 'Alice Owner', email: 'alice@example.com', workflow: 'cloud-office' },
      'invite-c1-key-1',
    );
    expect(c1Create.status).toBe(201);
    expect(c1Create.data.status).toBe('invited');
    const c1Guid = c1Create.data.customer_guid;

    const c1Replay = await req<CustomerRecord>(
      'POST',
      '/office/orch/customers',
      opJwt,
      { name: 'Alice Owner', email: 'alice@example.com', workflow: 'cloud-office' },
      'invite-c1-key-1',
    );
    expect(c1Replay.status).toBe(201);
    expect(c1Replay.data.customer_guid).toBe(c1Guid);

    const c1Dup = await req<{ type: string }>(
      'POST',
      '/office/orch/customers',
      opJwt,
      { name: 'Alice Owner', email: 'alice@example.com', workflow: 'cloud-office' },
      'invite-c1-key-2',
    );
    expect(c1Dup.status).toBe(409);
    expect(c1Dup.data.type).toBe('already-invited');

    // Invite Customer 2
    const c2Create = await req<CustomerRecord>(
      'POST',
      '/office/orch/customers',
      opJwt,
      { name: 'Bob Owner', email: 'bob@example.com', workflow: 'cloud-office' },
      'invite-c2-key-1',
    );
    const c2Guid = c2Create.data.customer_guid;

    const c1Jwt = makeTestJwt({ sub: 'sub-alice', email: 'alice@example.com' });
    const c2Jwt = makeTestJwt({ sub: 'sub-bob', email: 'bob@example.com' });

    // A09: Customer 1 first list_customers starts run -> welcome done, own-gmail waiting
    const c1List = await req<{ customers: CustomerRecord[] }>('GET', '/office/orch/customers', c1Jwt);
    expect(c1List.data.customers).toHaveLength(1);
    expect(c1List.data.customers[0]!.step).toBe('own-gmail');

    // Answer own-gmail & own-aws-account
    await req<RunRecord>(
      'POST',
      `/office/orch/customers/${c1Guid}/run/answers`,
      c1Jwt,
      { step: 'own-gmail', answers: { address: 'alice.office@gmail.com', mine: true }, yes: null },
      'ans-c1-gmail',
    );
    await req<RunRecord>(
      'POST',
      `/office/orch/customers/${c1Guid}/run/answers`,
      c1Jwt,
      { step: 'own-aws-account', answers: { ready: true, mine: true }, yes: null },
      'ans-c1-aws',
    );

    // A11: 11-digit AWS account number refused with 422 answer-refused
    const badAcc = await req<{ type: string }>(
      'POST',
      `/office/orch/customers/${c1Guid}/run/answers`,
      c1Jwt,
      { step: 'grant-access', answers: { account: '12345678901', done: true }, yes: null },
      'ans-c1-grant-bad11',
    );
    expect(badAcc.status).toBe(422);
    expect(badAcc.data.type).toBe('answer-refused');

    // A14: Wrong 12-digit account -> check-access fails -> ask-again returns to grant-access
    const wrongAcc = await req<RunRecord>(
      'POST',
      `/office/orch/customers/${c1Guid}/run/answers`,
      c1Jwt,
      { step: 'grant-access', answers: { account: '000000000000', done: true }, yes: null },
      'ans-c1-grant-wrong',
    );
    expect(wrongAcc.status).toBe(200);
    expect(wrongAcc.data.waiting_for?.step).toBe('grant-access');
    const grantUrl = new URL(wrongAcc.data.waiting_for!.access_grant_address!);
    expect(grantUrl.origin).toBe('https://ap-south-1.console.aws.amazon.com');
    expect(grantUrl.pathname).toBe('/cloudformation/home');
    expect(grantUrl.searchParams.get('region')).toBe('ap-south-1');
    const [grantRoute, grantQuery] = grantUrl.hash.slice(1).split('?');
    expect(grantRoute).toBe('/stacks/create/review');
    const grantParams = new URLSearchParams(grantQuery);
    expect(grantParams.get('stackName')).toBe('lotus-office-access');
    expect(grantParams.get('templateURL')).toBe('https://s3.example.com/templates/customer-access.cloudformation.yaml');
    expect(grantParams.get('param_TrustedAccount')).toBe('999988887777');
    expect(grantParams.get('param_TrustedRole')).toBe('orch-service-role');
    expect(grantParams.get('param_ExternalId')).toMatch(/^[A-Za-z0-9-]{32,64}$/);

    // A13: Correct 12-digit account passes check-access -> advances to choose-office
    const goodAcc = await req<RunRecord>(
      'POST',
      `/office/orch/customers/${c1Guid}/run/answers`,
      c1Jwt,
      { step: 'grant-access', answers: { account: '111122223333', done: true }, yes: null },
      'ans-c1-grant-ok',
    );
    expect(goodAcc.data.waiting_for?.step).toBe('choose-office');

    await req<RunRecord>(
      'POST',
      `/office/orch/customers/${c1Guid}/run/answers`,
      c1Jwt,
      { step: 'choose-office', answers: { size: 'low', region: 'ap-south-1' }, yes: null },
      'ans-c1-choose',
    );

    // A15: Decline make-office -> stays waiting, zero stack created
    const declined = await req<RunRecord>(
      'POST',
      `/office/orch/customers/${c1Guid}/run/answers`,
      c1Jwt,
      { step: 'make-office', answers: null, yes: false },
      'ans-c1-no',
    );
    expect(declined.data.waiting_for?.step).toBe('make-office');
    expect(aws.stacks.size).toBe(0);

    // A16-A17 & A20: Approve make-office -> stack, DNS, install-office once, check-office, open-desktop, ready
    const approved = await req<RunRecord>(
      'POST',
      `/office/orch/customers/${c1Guid}/run/answers`,
      c1Jwt,
      { step: 'make-office', answers: null, yes: true },
      'ans-c1-yes',
    );
    expect(approved.data.status).toBe('finished');
    expect(approved.data.steps).toHaveLength(10);
    expect(approved.data.steps.every((s) => s.status === 'done')).toBe(true);

    // A18-A20: Customer gets desktop token, verifies XML, operator gets not-allowed
    const c1Desk = await req<DesktopToken>('GET', `/office/orch/customers/${c1Guid}/desktop`, c1Jwt);
    expect(c1Desk.status).toBe(200);
    expect(c1Desk.data.session).toBe('office');

    const opDesk = await req<{ type: string }>('GET', `/office/orch/customers/${c1Guid}/desktop`, opJwt);
    expect(opDesk.status).toBe(403);
    expect(opDesk.data.type).toBe('not-allowed');

    const verifyOk = await fetch(`${base}/office/orch/desktop-tokens?customer=${c1Guid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        sessionId: 'office',
        authenticationToken: c1Desk.data.token,
        clientAddress: '203.0.113.5',
      }).toString(),
    });
    expect(await verifyOk.text()).toBe('<auth result="yes"><username>owner</username></auth>');

    // A19: Customer 1 token fails on Customer 2's verifier
    const verifyCross = await fetch(`${base}/office/orch/desktop-tokens?customer=${c2Guid}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        sessionId: 'office',
        authenticationToken: c1Desk.data.token,
        clientAddress: '203.0.113.5',
      }).toString(),
    });
    expect(await verifyCross.text()).toContain('result="no"');

    // A21-A22: Customer 2 signs in, pauses at own-aws-account, checks cross-customer isolation
    await req('GET', '/office/orch/customers', c2Jwt);
    await req(
      'POST',
      `/office/orch/customers/${c2Guid}/run/answers`,
      c2Jwt,
      { step: 'own-gmail', answers: { address: 'bob@gmail.com', mine: true }, yes: null },
      'ans-c2-gmail',
    );
    const c2Paused = await req<RunRecord>('GET', `/office/orch/customers/${c2Guid}/run`, c2Jwt);
    expect(c2Paused.data.waiting_for?.step).toBe('own-aws-account');

    for (const p of [
      `/office/orch/customers/${c1Guid}`,
      `/office/orch/customers/${c1Guid}/run`,
      `/office/orch/customers/${c1Guid}/report`,
      `/office/orch/customers/${c1Guid}/desktop`,
    ]) {
      const iso = await req<{ type: string }>('GET', p, c2Jwt);
      expect(iso.status).toBe(404);
      expect(iso.data.type).toBe('not-found');
    }

    // Complete Customer 2 in second AWS account (A23)
    await req(
      'POST',
      `/office/orch/customers/${c2Guid}/run/answers`,
      c2Jwt,
      { step: 'own-aws-account', answers: { ready: true, mine: true }, yes: null },
      'ans-c2-aws',
    );
    await req(
      'POST',
      `/office/orch/customers/${c2Guid}/run/answers`,
      c2Jwt,
      { step: 'grant-access', answers: { account: '444455556666', done: true }, yes: null },
      'ans-c2-grant',
    );
    await req(
      'POST',
      `/office/orch/customers/${c2Guid}/run/answers`,
      c2Jwt,
      { step: 'choose-office', answers: { size: 'low', region: 'eu-west-1' }, yes: null },
      'ans-c2-choose',
    );
    const c2Ready = await req<RunRecord>(
      'POST',
      `/office/orch/customers/${c2Guid}/run/answers`,
      c2Jwt,
      { step: 'make-office', answers: null, yes: true },
      'ans-c2-yes',
    );
    expect(c2Ready.data.status).toBe('finished');

    // A25-A28: Operator check, customer refusal, concurrent job refusal (409 job-running), v2 check, restart
    const custJobAttempt = await req<{ type: string }>(
      'POST',
      `/office/orch/customers/${c1Guid}/jobs`,
      c1Jwt,
      { job: 'check' },
      'job-c1-cust',
    );
    expect(custJobAttempt.status).toBe(403);
    expect(custJobAttempt.data.type).toBe('not-allowed');

    const check1 = await req<OfficeJob>(
      'POST',
      `/office/orch/customers/${c1Guid}/jobs`,
      opJwt,
      { job: 'check' },
      'job-op-check1',
    );
    expect(check1.data.status).toBe('done');
    expect(Object.keys(check1.data.reports)).toHaveLength(12);

    // Concurrent job test (simulate active working job in store -> 409 job-running)
    await store.createOfficeJob({
      job_guid: '0193e7a4-5c31-7b62-9f14-3b4c5d6e7fff',
      customer_guid: c1Guid,
      job: 'update',
      status: 'working',
      script: { id: 'update-office', version: 1 },
      started_at: new Date().toISOString(),
      finished_at: null,
      reports: {},
      failure: null,
    });
    const concurrent = await req<{ type: string }>(
      'POST',
      `/office/orch/customers/${c1Guid}/jobs`,
      opJwt,
      { job: 'check' },
      'job-op-conc',
    );
    expect(concurrent.status).toBe(409);
    expect(concurrent.data.type).toBe('job-running');

    // X03: Customer cannot remove office while job is working -> 409 still-working
    const remWhileWorking = await req<{ type: string }>(
      'POST',
      `/office/orch/customers/${c1Guid}/removal`,
      c1Jwt,
      { yes: true },
      'rem-c1-working',
    );
    expect(remWhileWorking.status).toBe(409);
    expect(remWhileWorking.data.type).toBe('still-working');

    // Finish simulated update job, test A27 (13th check value) & A28 (restart)
    await store.updateOfficeJob({
      job_guid: '0193e7a4-5c31-7b62-9f14-3b4c5d6e7fff',
      customer_guid: c1Guid,
      job: 'update',
      status: 'done',
      script: { id: 'update-office', version: 1 },
      started_at: new Date().toISOString(),
      finished_at: new Date().toISOString(),
      reports: { packages_updated: '5', status: 'done' },
      failure: null,
    });

    const latestCheckTmpl = (await store.getLatestTemplate('script', 'check-office'))!
      .template as unknown as ScriptTemplate;
    const v2Check: ScriptTemplate = {
      ...latestCheckTmpl,
      reports: [...latestCheckTmpl.reports, 'kernel_version'],
      commands: `${latestCheckTmpl.commands}\necho "kernel_version=$(uname -r)"\n`,
    };
    await service.registerTemplate(opCaller, { kind: 'script', template: v2Check });
    aws.checkScriptExtraOutput = true;
    const check2 = await req<OfficeJob>(
      'POST',
      `/office/orch/customers/${c1Guid}/jobs`,
      opJwt,
      { job: 'check' },
      'job-op-check2',
    );
    expect(Object.keys(check2.data.reports)).toHaveLength(13);
    expect(check2.data.reports.kernel_version).toBe('6.8.0-generic');

    const restartJob = await req<OfficeJob>(
      'POST',
      `/office/orch/customers/${c1Guid}/jobs`,
      opJwt,
      { job: 'restart' },
      'job-op-restart',
    );
    expect(restartJob.data.status).toBe('done');
    expect(restartJob.data.reports.desktop_running).toBe('yes');
    expect(aws.rebootCount).toBe(1);

    // A30: Customer 1 ready report passes schema and omits email & AWS account number
    const rep1 = await req<OfficeReport>('GET', `/office/orch/customers/${c1Guid}/report`, c1Jwt);
    expect(rep1.status).toBe(200);
    expect(rep1.data.status).toBe('ready');
    expect(rep1.data.backup).toEqual({ every_hours: 24, kept: 7, state: 'on' });
    const rep1Text = JSON.stringify(rep1.data);
    expect(rep1Text).not.toContain('alice@example.com');
    expect(rep1Text).not.toContain('111122223333');

    // A32-A33: Operator removal refused; Customer 2 exits, revokes access, repeats safely
    const opRemove = await req<{ type: string }>(
      'POST',
      `/office/orch/customers/${c2Guid}/removal`,
      opJwt,
      { yes: true },
      'rem-op',
    );
    expect(opRemove.status).toBe(403);
    expect(opRemove.data.type).toBe('not-allowed');

    const c2Leave1 = await req<Removal>(
      'POST',
      `/office/orch/customers/${c2Guid}/removal`,
      c2Jwt,
      { yes: true },
      'rem-c2-1',
    );
    expect(c2Leave1.status).toBe(202);
    expect(c2Leave1.data.status).toBe('leaving');
    expect(c2Leave1.data.access_removal_address).toContain('console.aws.amazon.com');

    aws.revokedAccounts.add('444455556666');
    const c2Leave2 = await req<Removal>(
      'POST',
      `/office/orch/customers/${c2Guid}/removal`,
      c2Jwt,
      { yes: true },
      'rem-c2-2',
    );
    expect(c2Leave2.data.status).toBe('left');
    const c2Leave3 = await req<Removal>(
      'POST',
      `/office/orch/customers/${c2Guid}/removal`,
      c2Jwt,
      { yes: true },
      'rem-c2-3',
    );
    expect(c2Leave3.data.status).toBe('left');
    const c2DeskAfter = await req<{ type: string }>(
      'GET',
      `/office/orch/customers/${c2Guid}/desktop`,
      c2Jwt,
    );
    expect(c2DeskAfter.status).toBe(409);
    expect(c2DeskAfter.data.type).toBe('office-not-ready');

    // A35: Active office blocks teardown; once Customer 1 leaves, teardown guard clears
    expect(await service.hasActiveOffices()).toBe(true);
    await req('POST', `/office/orch/customers/${c1Guid}/removal`, c1Jwt, { yes: true }, 'rem-c1-1');
    aws.revokedAccounts.add('111122223333');
    await req('POST', `/office/orch/customers/${c1Guid}/removal`, c1Jwt, { yes: true }, 'rem-c1-2');
    expect(await service.hasActiveOffices()).toBe(false);

    // A34: Audit all emitted ClickHouse events for zero PII/answers/account numbers
    const allEventsText = JSON.stringify(events.events);
    expect(allEventsText).not.toContain('alice@example.com');
    expect(allEventsText).not.toContain('alice.office@gmail.com');
    expect(allEventsText).not.toContain('111122223333');
    expect(allEventsText).not.toContain('444455556666');
  });

  it('recovers failed check-office after 3 attempts via continue_run without creating a second machine (A29)', async () => {
    const { base, aws, seedAllEightTemplates } = await startServer();
    const opCaller = { sub: 'op-1', email: 'op@lotus.test', role: 'operator' as const };
    const opJwt = makeTestJwt({ sub: 'op-1', email: 'op@lotus.test', groups: ['orch-operators'] });
    await seedAllEightTemplates(opCaller);

    const cRes = await fetch(`${base}/office/orch/customers`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${opJwt}`,
        'Content-Type': 'application/json',
        'Idempotency-Key': 'a29-invite-001',
      },
      body: JSON.stringify({ name: 'Carol Retry', email: 'carol@example.com', workflow: 'cloud-office' }),
    });
    const carol = (await cRes.json()) as CustomerRecord;
    const cJwt = makeTestJwt({ sub: 'sub-carol', email: 'carol@example.com' });

    const postAns = (
      step: string,
      answers: Record<string, string | boolean> | null,
      yes: boolean | null,
      k: string,
    ) =>
      fetch(`${base}/office/orch/customers/${carol.customer_guid}/run/answers`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cJwt}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': k,
        },
        body: JSON.stringify({ step, answers, yes }),
      }).then((r) => r.json() as Promise<RunRecord>);

    await fetch(`${base}/office/orch/customers`, { headers: { Authorization: `Bearer ${cJwt}` } });
    await postAns('own-gmail', { address: 'carol@gmail.com', mine: true }, null, 'a29-step-001');
    await postAns('own-aws-account', { ready: true, mine: true }, null, 'a29-step-002');
    await postAns('grant-access', { account: '111122223333', done: true }, null, 'a29-step-003');
    await postAns('choose-office', { size: 'low', region: 'us-east-1' }, null, 'a29-step-004');

    // Stop instance right before check-office runs by failing SSM after install
    const origGetResult = aws.getSsmCommandResult.bind(aws);
    let installDone = false;
    aws.getSsmCommandResult = async (creds, reg, cmdId, instId) => {
      if (!installDone) {
        installDone = true;
        return origGetResult(creds, reg, cmdId, instId);
      }
      return { commandId: cmdId, status: 'Failed', stdout: '', stderr: 'Stopped machine for A29' };
    };

    const failedRun = await postAns('make-office', null, true, 'a29-step-005');
    expect(failedRun.status).toBe('failed');
    const checkStep = failedRun.steps.find((s) => s.id === 'check-office')!;
    expect(checkStep.status).toBe('failed');
    expect(checkStep.attempts).toBe(3);

    // Start machine again and call continue_run
    aws.getSsmCommandResult = origGetResult;
    const contRes = await fetch(`${base}/office/orch/customers/${carol.customer_guid}/run/continuation`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${opJwt}`, 'Idempotency-Key': 'a29-cont-001' },
    });
    expect(contRes.status).toBe(202);
    const finished = (await contRes.json()) as RunRecord;
    expect(finished.status).toBe('finished');
    expect(aws.stacks.size).toBe(1);
  });
});
