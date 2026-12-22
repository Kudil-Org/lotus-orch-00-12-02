// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
// Independent NEGATIVE audit probes, intentionally separate from verify:local.
// All identifiers and credentials are synthetic. No real AWS requests are sent.
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { CloudFormationClient } from '@aws-sdk/client-cloudformation';
import { uuidv7, detectSecretAskedInForm } from '@lotus-orch/shared';
import { createTestHarness } from '../tests/helpers/in-memory-harness.ts';
import { RealAwsGateway } from '../packages/service/dist/index.js';
import { assertNoActiveOffices } from '../packages/cli/dist/commands/bring-down.js';

const operator = { role: 'operator', sub: 'operator', email: 'operator@example.com' };
const choice = { size: 'low', region: 'ap-south-1' };
async function prepare(approve = true) {
  const h = createTestHarness();
  await h.seedAllEightTemplates(operator);
  const caller = { role: 'customer', sub: 'sub-first', email: 'first@example.com' };
  const { body } = await h.service.createCustomer(operator, uuidv7(), {
    name: 'First', email: caller.email, workflow: 'cloud-office',
  });
  const id = body.customer_guid;
  const answer = (step, answers, yes = null) =>
    h.service.answerStep(caller, id, uuidv7(), { step, answers, yes });
  await h.service.listCustomers(caller);
  await answer('own-gmail', { address: 'first@gmail.com', mine: true });
  await answer('own-aws-account', { ready: true, mine: true });
  await answer('grant-access', { account: '111122223333', done: true });
  await answer('choose-office', choice);
  if (approve) await answer('make-office', null, true);
  return { ...h, caller, id, answer };
}

test('G01 distinct logical stack generations must use distinct request tokens', async t => {
  const tokens = [];
  t.mock.method(CloudFormationClient.prototype, 'send', async function(command) {
    tokens.push(command.input.ClientRequestToken);
    return { StackId: 'synthetic-stack' };
  });
  const aws = new RealAwsGateway({ providerRegion: choice.region, cognitoUserPoolId: 'synthetic', route53ZoneId: 'synthetic' });
  const cred = { accessKeyId: 'synthetic', secretAccessKey: 'synthetic', sessionToken: 'synthetic' };
  const args = [cred, choice.region, 'lotus-office', 'https://example.invalid/template', choice.size, 'same-owner'];
  await aws.createOfficeStack(...args); // generation 1; assume separately confirmed deleted
  await aws.createOfficeStack(...args); // generation 2
  assert.notEqual(tokens[0], tokens[1]);
});

test('G06 desktop token must not be issued for externally deleted office', async () => {
  const h = await prepare();
  h.aws.stacks.clear();
  assert.equal((await h.service.getOfficeReport(operator, h.id)).machine.state, 'none');
  await assert.rejects(h.service.getDesktop(h.caller, h.id), { type: 'office-not-ready' });
});

test('G07 empty typed health fields must not make a check successful', async () => {
  const h = await prepare();
  const template = (await h.store.getLatestTemplate('script', 'check-office')).template;
  h.aws.getSsmCommandResult = async (_creds, _region, commandId) => ({
    commandId, status: 'Success',
    stdout: template.reports.filter(k => k !== 'failed_at').map(k => k + '=' + (k === 'status' ? 'done' : '')).join('\n'),
    stderr: '',
  });
  const { body } = await h.service.startOfficeJob(operator, h.id, uuidv7(), { job: 'check' });
  assert.notEqual(body.status, 'done');
});

test('G08 failure trailer must not coexist with accepted status=done', async () => {
  const h = await prepare();
  const original = h.aws.getSsmCommandResult.bind(h.aws);
  h.aws.getSsmCommandResult = async (...args) => {
    const result = await original(...args);
    return { ...result, stdout: result.stdout + '\nfailed_at=unexpected-trailing-error' };
  };
  const { body } = await h.service.startOfficeJob(operator, h.id, uuidv7(), { job: 'check' });
  assert.notEqual(body.status, 'done');
});

test('G09 custom form must reject collection of authentication code', async () => {
  const h = await prepare(false);
  const form = structuredClone((await h.store.getLatestTemplate('form', 'own-gmail')).template);
  form.fields[0].id = 'login-code';
  form.fields[0].label = 'Enter your authentication code';
  form.fields[0].help = 'Type the six digits from your sign-in app.';
  assert.ok(detectSecretAskedInForm(form), 'Secret-request detection returned null');
});

test('G10 finished office-free workflow must not prevent teardown', () => {
  assert.doesNotThrow(() => assertNoActiveOffices([{ status: 'ready', run_status: 'finished', office: { state: 'none' } }]));
});

test('G11 stack ready without installer completion must not report desktop ready', async () => {
  const h = await prepare();
  const office = await h.store.getOffice(h.id);
  await h.store.upsertOffice({ ...office, state: 'making', installed: null });
  const report = await h.service.getOfficeReport(operator, h.id);
  assert.notEqual(report.machine.state, 'ready');
});

test('G03 authenticated terminal workflow failure must be recorded, not rejected', async () => {
  const h = createTestHarness();
  h.windmill.inline = false;
  await h.seedAllEightTemplates(operator);
  const caller = { role: 'customer', sub: 'sub-first', email: 'first@example.com' };
  const { body } = await h.service.createCustomer(operator, uuidv7(), { name: 'First', email: caller.email, workflow: 'cloud-office' });
  await h.service.listCustomers(caller);
  const id = body.customer_guid;
  const run = await h.store.getRun(id);
  const state = await h.store.progress(id);
  assert.ok(state.wake, 'Expected pending callback');
  const report = { customer_guid: id, step: run.current_step_id, status: 'failed', reports: { wake: state.wake, purpose: 'step' }, failure: 'Synthetic callback failed' };
  const raw = JSON.stringify(report);
  const signature = createHmac('sha256', h.auth.hmacSecret).update(raw).digest('hex');
  await h.service.recordStep(raw, signature, report);
  assert.equal((await h.store.getRun(id)).status, 'failed');
});

test('G12 rejected signed callback must not consume the pending wake', async () => {
  const h = createTestHarness();
  h.windmill.inline = false;
  await h.seedAllEightTemplates(operator);
  const caller = { role: 'customer', sub: 'sub-first', email: 'first@example.com' };
  const { body } = await h.service.createCustomer(operator, uuidv7(), { name: 'First', email: caller.email, workflow: 'cloud-office' });
  await h.service.listCustomers(caller);
  const id = body.customer_guid;
  const run = await h.store.getRun(id);
  const state = await h.store.progress(id);
  assert.ok(state.wake);
  const report = { customer_guid: id, step: run.current_step_id, status: 'waiting', reports: { wake: state.wake, purpose: 'step' }, failure: null };
  const raw = JSON.stringify(report);
  const signature = createHmac('sha256', h.auth.hmacSecret).update(raw).digest('hex');
  await assert.rejects(h.service.recordStep(raw, signature, report), { type: 'invalid-request' });
  assert.equal((await h.store.progress(id)).wake, state.wake);
});

test('G06 existing desktop token must not authenticate after office is deleted', async () => {
  const h = await prepare();
  const token = await h.service.getDesktop(h.caller, h.id);
  h.aws.stacks.clear();
  const response = await h.service.verifyDesktopToken({ authenticationToken: token.token, sessionId: 'office', clientAddress: '192.0.2.1' }, h.id);
  assert.ok(response.includes('result="no"'), 'Verifier returned yes for an externally deleted office');
});
