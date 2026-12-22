// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, it, expect, vi } from 'vitest';
import { uuidv7 } from '@lotus-orch/shared';
import { createTestHarness } from '../helpers/in-memory-harness.js';
import {
  HttpWindmillClient,
  type WindmillStartPayload,
  CognitoAuthVerifier,
} from '../../packages/service/dist/index.js';
import { OrchApiClient, sanitizeToolResultForModel } from '../../packages/ui/src/lib/orch-client.js';

const operator = { sub: 'op', role: 'operator' as const, email: 'operator@example.test' };
const customer = { sub: 'sub-first', role: 'customer' as const, email: 'first@example.test' };
async function setup() {
  const h = createTestHarness();
  const queue: WindmillStartPayload[] = [];
  const history: string[] = [];
  // Exercise the actual callback branch with deterministic delivery instead of requiring a cloud account.
  Object.assign(h.windmill, {
    inline: false,
    startWorkflow: async (p: WindmillStartPayload) => {
      queue.push(p);
      return { jobId: uuidv7() };
    },
  });
  await h.seedAllEightTemplates(operator);
  const {
    body: { customer_guid: id },
  } = await h.service.createCustomer(operator, uuidv7(), {
    email: customer.email,
    name: 'First',
    workflow: 'cloud-office',
  });
  const run = () => h.service.getRun(customer, id);
  const post = async (p: WindmillStartPayload, status: string, wake = p.wake) => {
    const step = p.workflow.steps[p.start_step_index]!.id;
    const report = {
      customer_guid: id,
      step,
      status,
      failure: null,
      reports: {
        wake,
        purpose: p.purpose,
        ...(status === 'waiting'
          ? { resume0: 'http://windmill.test/api/w/orch/jobs/resume/test', after: 'after-' + p.wake }
          : {}),
      },
    };
    const rawBody = JSON.stringify(report);
    const signature = createHmac('sha256', h.auth.hmacSecret).update(rawBody).digest('hex');
    const response = await h.router.handle({
      method: 'POST',
      path: '/office/orch/step-results',
      query: {},
      headers: { 'x-orch-signature': signature },
      rawBody,
    });
    expect(response.status, response.body).toBe(200);
  };
  let pause: WindmillStartPayload | undefined;
  const next = async () => {
    const p = queue.shift()!;
    expect(p).toBeTruthy();
    history.push(p.workflow.steps[p.start_step_index]!.id);
    if (p.wait) pause = p;
    await post(p, p.wait ? 'waiting' : 'working');
    return p;
  };
  const drain = async () => {
    for (let i = 0; i < 35 && queue.length; i++) await next();
    expect(queue.length).toBe(0);
  };
  const answer = async (answers: Record<string, string | boolean> | null, yes: boolean | null = null) => {
    const p = pause!;
    const { body } = await h.service.answerStep(customer, id, uuidv7(), {
      step: p.workflow.steps[p.start_step_index]!.id,
      answers,
      yes,
    });
    if (yes !== false) await post(p, 'done', 'after-' + p.wake);
    return body;
  };
  const start = async () => {
    await h.service.listCustomers(customer);
    await drain();
    await answer({ address: 'owner.demo@gmail.com', mine: true });
    await drain();
    await answer({ ready: true, mine: true });
    await drain();
    await answer({ account: '111122223333', done: true });
    await drain();
    await answer({ size: 'low', region: 'eu-west-1' });
    await drain();
  };
  return { ...h, queue, id, history, next, drain, post, run, answer, start };
}

describe('durable workflow and external boundaries', () => {
  it('waits without polling, keeps consent and handles delayed stack, agent and installer', async () => {
    const h = await setup();
    await h.start();
    expect((await h.answer(null, false)).status).toBe('waiting');
    expect(h.queue).toHaveLength(0);
    expect(h.aws.stacks.size).toBe(0);
    await h.answer(null, true);
    await h.next();
    const stack = [...h.aws.stacks.values()][0]!;
    stack.status = 'CREATE_IN_PROGRESS';
    expect(h.queue[0]?.delay).toBe(60);
    const tick = await h.next();
    await h.post(tick, 'working');
    expect(h.queue).toHaveLength(1);
    expect(h.aws.ssmCalls).toHaveLength(0);
    stack.status = 'CREATE_COMPLETE';
    vi.spyOn(h.aws, 'isSsmInstanceOnline').mockResolvedValueOnce(false);
    await h.next();
    expect(h.aws.ssmCalls).toHaveLength(0);
    await h.next();
    vi.spyOn(h.aws, 'getSsmCommandResult').mockResolvedValueOnce({
      commandId: 'c',
      status: 'InProgress',
      stdout: '',
      stderr: '',
    });
    await h.next();
    expect(h.aws.ssmCalls).toHaveLength(1);
    await h.drain();
    const run = await h.run();
    expect(run.status).toBe('finished');
    expect(run.steps).toHaveLength(10);
    expect(run.steps.every((s) => s.status === 'done' && s.attempts === 1)).toBe(true);
    expect(h.events.events.filter((e) => e.name === 'run.finished')).toHaveLength(1);
    expect(h.aws.ssmCalls).toHaveLength(2);
    expect(h.windmill.resumes).toBe(5);
  });
  it.each(['check', 'update', 'restart'] as const)(
    'observes %s to completion without duplicate sends',
    async (job) => {
      const h = await setup();
      await h.start();
      await h.answer(null, true);
      await h.drain();
      const { body } = await h.service.startOfficeJob(operator, h.id, uuidv7(), { job });
      expect(body.status).toBe('working');
      expect(h.queue[0]?.delay).toBe(60);
      vi.spyOn(h.aws, 'getSsmCommandResult').mockResolvedValueOnce({
        commandId: 'x',
        status: 'InProgress',
        stdout: '',
        stderr: '',
      });
      await h.drain();
      expect((await h.service.getOfficeJob(operator, h.id, body.job_guid)).status).toBe('done');
      expect(h.aws.ssmCalls).toHaveLength(3);
      expect(h.aws.rebootCount).toBe(job === 'restart' ? 1 : 0);
      expect(h.events.events.filter((e) => e.name === 'job.done')).toHaveLength(1);
    },
  );
  it('retains DNS during deletion and waits for confirmed revocation', async () => {
    const h = await setup();
    await h.start();
    await h.answer(null, true);
    await h.drain();
    const remove = () => h.service.removeOffice(customer, h.id, uuidv7(), { yes: true });
    const { body } = await remove();
    expect(body.status).toBe('leaving');
    expect(h.aws.dnsRecords.size).toBe(1);
    await h.drain();
    expect(h.aws.dnsRecords.size).toBe(0);
    expect((await remove()).body.access_removal_address).toContain('ap-south-1');
    h.aws.revokedAccounts.add('111122223333');
    expect((await remove()).body.status).toBe('left');
    expect((await h.service.getOfficeReport(customer, h.id)).status).toBe('left');
    expect(h.events.events.filter((e) => e.name === 'office.removed')).toHaveLength(1);
  });
  it('ignores duplicate signed deliveries and keeps one waiting event', async () => {
    const h = await setup();
    await h.service.listCustomers(customer);
    const p = await h.next();
    await h.next();
    await h.post(p, 'working');
    expect((await h.run()).waiting_for?.step).toBe('own-gmail');
    expect(h.events.events.filter((e) => e.name === 'step.waiting')).toHaveLength(1);
  });
  it('never reassigns an invitation to a different Cognito subject with the same email', async () => {
    const h = await setup();
    const other = { ...customer, sub: 'other', emailVerified: true };
    expect((await h.service.listCustomers(other)).customers).toHaveLength(0);
    await expect(h.service.getCustomer(other, h.id)).rejects.toMatchObject({ type: 'not-found' });
    expect((await h.store.getCustomerByGuid(h.id))?.cognito_sub).toBe(customer.sub);
  });
  it('coalesces an in-flight invitation and refuses changed payloads', async () => {
    const h = await setup();
    const key = uuidv7();
    const create = (name: string) =>
      h.service.createCustomer(operator, key, {
        name,
        email: 'other@example.com',
        workflow: 'cloud-office',
      });
    const [one, two] = await Promise.all([create('One'), create('One')]);
    expect(one.body.customer_guid).toBe(two.body.customer_guid);
    await expect(create('Two')).rejects.toMatchObject({ type: 'invalid-request' });
  });
  it('checks subject, expiry, session and readiness before emitting desktop.opened', async () => {
    const h = await setup();
    await h.start();
    await h.answer(null, true);
    await h.drain();
    const d = await h.service.getDesktop(customer, h.id);
    const q = { authenticationToken: d.token, clientAddress: '127.0.0.1', sessionId: 'office' };
    expect(await h.service.verifyDesktopToken(q)).toContain('result="no"');
    expect(await h.service.verifyDesktopToken(q, h.id)).toContain('result="yes"');
    const time = vi.spyOn(Date, 'now').mockReturnValue(Date.parse(d.expires_at));
    try {
      expect(await h.service.verifyDesktopToken(q, h.id)).toContain('result="no"');
    } finally {
      time.mockRestore();
    }
    expect(h.events.events.at(-1)?.outcome).toBe('refused');
  });
  it('refuses off-origin resume references before a network call', async () => {
    const c = new HttpWindmillClient('http://wm.test', 'orch', 'f/orch/runner', 'local');
    await expect(c.resumeWorkflow('https://other.invalid/api/resume', {})).rejects.toThrow(
      'Invalid resume',
    );
  });
  it('does not treat a similar group name as an operator', async () => {
    const auth = new CognitoAuthVerifier('us-east-1', 'pool', 'client', 'orch-operators', 'local');
    expect(
      (
        await auth.authenticateBearer(undefined, {
          sub: 'owner',
          'cognito:groups': '[orch-operators-test]',
        })
      ).role,
    ).toBe('customer');
  });
  it('never dispatches a model-supplied write or sends answers back to the model', async () => {
    const tools = JSON.parse(readFileSync('packages/ui/src/generated/openapi-tools.json', 'utf8'));
    const client = new OrchApiClient('https://invalid.test', 'test');
    const call = vi.spyOn(client, 'callOperation').mockResolvedValue({});
    for (const tool of tools.filter((t: any) => t.method === 'POST')) {
      expect(await client.executeGeneratedTool(tool, { body: { yes: true } })).toHaveProperty(
        'requires_confirmation',
        true,
      );
    }
    expect(call).not.toHaveBeenCalled();
    const office = { state: 'ready', size: 'high', region: 'eu-west-1' };
    for (const tool of tools) {
      const raw = {
        office,
        customers: [{ office }],
        templates: [],
        reports: { value: 'private' },
        token: 'private',
        email: 'private',
        answers: 'private',
      };
      expect(JSON.stringify(sanitizeToolResultForModel(tool.operationId, raw))).not.toMatch(
        /private|eu-west-1|high/,
      );
      expect(JSON.stringify(tool.parametersJsonSchema)).not.toContain('"$ref"');
    }
  });
  it('exports a real suspension followed by a resume module and a passive sleep', () => {
    const flow = JSON.parse(readFileSync('windmill/orch_workflow_runner.flow.json', 'utf8'));
    const [delay, branch] = flow.value.modules;
    expect(delay.sleep.expr).toBe('flow_input.delay');
    const [wait, resume] = branch.value.branches[0].modules;
    expect(wait.suspend.required_events).toBe(1);
    expect(wait.value.content).toContain('getResumeUrls');
    expect(resume.value.content).toContain("status:'done'");
  });
});

describe('additional acceptance failure cases', () => {
  it('leaves customer data unchanged on a bad account response', async () => {
    const h = await setup();
    await h.service.listCustomers(customer);
    await h.drain();
    await h.answer({ address: 'test.office@gmail.com', mine: true });
    await h.drain();
    await h.answer({ ready: true, mine: true });
    await h.drain();
    const before = await h.run();
    await expect(h.answer({ account: '12345678901', done: true })).rejects.toMatchObject({
      type: 'answer-refused',
    });
    expect(await h.run()).toEqual(before);
    expect(await h.store.getFormAnswers(h.id, 'grant-access')).toBeNull();
  });
  it('refuses invalid script output and replaces the failed installation', async () => {
    const h = await setup();
    await h.start();
    vi.spyOn(h.aws, 'getSsmCommandResult').mockResolvedValueOnce({
      commandId: 'x',
      status: 'Success',
      stdout: 'status=done',
      stderr: '',
    });
    await h.answer(null, true);
    await h.drain();
    expect((await h.run()).waiting_for?.step).toBe('choose-office');
    expect(h.aws.stacks.size).toBe(0);
    expect(h.aws.dnsRecords.size).toBe(0);
    expect((await h.store.getOffice(h.id))?.installed).toBeNull();
    expect(h.aws.ssmCalls[0]?.script).toContain('first-command');
  });
  it('does not touch an existing stack with a different owner', async () => {
    const h = await setup();
    await h.start();
    const foreign = {
      exists: true,
      status: 'CREATE_COMPLETE',
      machineId: 'other',
      machineAddress: '192.0.2.45',
      statusReason: null,
      owner: uuidv7(),
    };
    h.aws.stacks.set('111122223333:eu-west-1:lotus-office', foreign);
    await h.answer(null, true);
    await h.drain();
    expect((await h.run()).waiting_for?.step).toBe('choose-office');
    expect(h.aws.ssmCalls).toHaveLength(0);
    expect([...h.aws.stacks.values()]).toEqual([foreign]);
  });
  it('fails maintenance after access revocation and emits exactly one result', async () => {
    const h = await setup();
    await h.start();
    await h.answer(null, true);
    await h.drain();
    h.aws.revokedAccounts.add('111122223333');
    const result = await h.service.startOfficeJob(operator, h.id, uuidv7(), { job: 'check' });
    expect(result.body.status).toBe('failed');
    expect(h.events.events.filter((e) => e.name === 'job.done' && e.outcome === 'failed')).toHaveLength(1);
    expect(h.aws.ssmCalls).toHaveLength(2);
  });
  it('preserves the office during an attempted early departure while work is pending', async () => {
    const h = await setup();
    await h.start();
    await h.answer(null, true);
    await h.next();
    await expect(h.service.removeOffice(customer, h.id, uuidv7(), { yes: true })).rejects.toMatchObject({
      type: 'still-working',
    });
    expect(h.aws.stacks.size).toBe(1);
  });
  it('never grants a token before the last health check completes', async () => {
    const h = await setup();
    await h.start();
    await h.answer(null, true);
    await h.next();
    await h.next();
    await h.next();
    expect((await h.store.getOffice(h.id))?.state).toBe('ready');
    await expect(h.service.getDesktop(customer, h.id)).rejects.toMatchObject({ type: 'office-not-ready' });
  });
  it('rejects a malformed signed step ID before recording anything', async () => {
    const h = await setup();
    const rawBody = JSON.stringify({
      customer_guid: h.id,
      step: 's'.repeat(64),
      status: 'working',
      reports: {},
      failure: null,
    });
    const signature = createHmac('sha256', h.auth.hmacSecret).update(rawBody).digest('hex');
    const r = await h.router.handle({
      method: 'POST',
      path: '/office/orch/step-results',
      query: {},
      headers: { 'x-orch-signature': signature },
      rawBody,
    });
    expect(r.status).toBe(400);
    expect(JSON.parse(r.body).type).toBe('invalid-request');
    expect(h.store.attempts).toHaveLength(0);
  });
  it('resolves only an exact, verified operator group from a gateway claim', async () => {
    const auth = new CognitoAuthVerifier('us-east-1', 'pool', 'client', 'orch-operators', 'local');
    const who = await auth.authenticateBearer(undefined, {
      sub: 'op',
      'cognito:groups': '["staff","orch-operators"]',
    });
    expect(who.role).toBe('operator');
  });
});
