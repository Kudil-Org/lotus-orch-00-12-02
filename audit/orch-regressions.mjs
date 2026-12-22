// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
// Offline checks. Run after building from the repository root with Node 24.
// node --experimental-transform-types --test audit/orch-regressions.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';
import { uuidv7 } from '@lotus-orch/shared';
import { createTestHarness } from '../tests/helpers/in-memory-harness.ts';
import { PostgresOrchStore } from '../packages/service/dist/store/postgres-store.js';

const operator = { role: 'operator', sub: 'operator', email: 'operator@example.com' };
const choice = { size: 'low', region: 'ap-south-1' };
async function setup() {
  const h = createTestHarness();
  await h.seedAllEightTemplates(operator);
  const { service } = h;
  async function prepare(name = 'first', account = '111122223333', region = choice.region) {
    const caller = { role: 'customer', sub: 'sub-' + name, email: name + '@example.com' };
    const { body } = await service.createCustomer(operator, uuidv7(), {
      name, email: caller.email, workflow: 'cloud-office',
    });
    const id = body.customer_guid;
    const answer = (step, answers, yes = null) =>
      service.answerStep(caller, id, uuidv7(), { step, answers, yes });
    await service.listCustomers(caller);
    await answer('own-gmail', { address: name + '@gmail.com', mine: true });
    await answer('own-aws-account', { ready: true, mine: true });
    await answer('grant-access', { account, done: true });
    await answer('choose-office', { ...choice, region });
    return {
      id, caller, answer,
      approve: () => answer('make-office', null, true),
      remove: () => service.removeOffice(caller, id, uuidv7(), { yes: true }),
    };
  }
  return { ...h, prepare };
}

test('R01 Two offices created in one timestamp window have distinct DNS records', async (t) => {
  t.mock.method(Date, 'now', () => 1800000000000);
  const h = await setup();
  const a = await h.prepare();
  const b = await h.prepare('second', '444455556666');
  await a.approve();
  await b.approve();
  assert.notEqual(a.id, b.id);
  assert.equal(h.aws.stacks.size, 2);
  assert.equal(h.aws.dnsRecords.size, 2);
});

test('R02 Windmill outage surfaces a dependency failure on run start', async () => {
  const h = await setup();
  h.windmill.startWorkflow = async () => { throw new Error('offline'); };
  await assert.rejects(h.prepare(), { type: 'part-not-answering' });
});

test('R03 Answering a suspended form actually resumes Windmill', async () => {
  const h = await setup();
  await h.prepare();
  assert.ok(h.windmill.resumes > 0, 'No resume after four form answers');
});

test('R04 Failed first install is never sent twice to one instance', async () => {
  const h = await setup();
  const a = await h.prepare();
  const read = h.aws.getSsmCommandResult.bind(h.aws);
  const create = h.aws.createOfficeStack.bind(h.aws);
  let generation = 0;
  h.aws.createOfficeStack = async (...args) => {
    assert.equal(h.aws.stacks.size, 0, 'Replacement requires deletion first');
    await create(...args);
    for (const stack of h.aws.stacks.values()) stack.machineId = 'i-generation-' + (++generation);
  };
  let first = true;
  h.aws.getSsmCommandResult = async (...args) => {
    if (!first) return read(...args);
    first = false;
    return { commandId: args[2], status: 'Failed', stdout: 'status=failed', stderr: '' };
  };
  assert.equal((await a.approve()).body.waiting_for.step, 'choose-office');
  await a.answer('choose-office', choice);
  await a.approve();
  const ids = h.aws.ssmCalls.filter(x => x.script.includes('lotus-office-install.log')).map(x => x.instanceId);
  assert.ok(new Set(ids).size === ids.length,
    'Same instance received the install again without a confirmed replacement');
});

test('R05 A pending command does not consume all three check attempts', async () => {
  const h = await setup();
  const a = await h.prepare();
  const read = h.aws.getSsmCommandResult.bind(h.aws);
  h.aws.getSsmCommandResult = async (...args) => h.aws.ssmCalls.length === 1
    ? read(...args) : { commandId: args[2], status: 'InProgress', stdout: '', stderr: '' };
  await a.approve();
  assert.equal(h.aws.ssmCalls.length - 1, 1, 'One pending check should not trigger a second send');
});

test('R06 Simultaneous jobs admit one request and refuse the other', async () => {
  const h = await setup();
  const a = await h.prepare();
  await a.approve();
  const results = await Promise.allSettled([1, 2].map(() =>
    h.service.startOfficeJob(operator, a.id, uuidv7(), { job: 'check' })));
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(results.find(x => x.status === 'rejected').reason.type, 'job-running');
});

test('R07 Ready report retains the version of the installer that actually ran', async () => {
  const h = await setup();
  const a = await h.prepare();
  const old = await h.store.getLatestTemplate('script', 'install-office');
  await h.service.registerTemplate(operator, {
    kind: 'script', template: { ...old.template, name: 'Replacement installer' },
  });
  await a.approve();
  const report = await h.service.getOfficeReport(operator, a.id);
  assert.equal(report.installed.script.version, old.version);
});

test('R08 PostgreSQL DATE survives the production office mapper', async () => {
  const day = '2027-03-18';
  const raw = pg.types.getTypeParser(1082, 'text')(day);
  const store = new PostgresOrchStore({ query: async () => ({ rows: [{ certificate_until: raw }] }) });
  assert.equal((await store.getOffice(uuidv7())).certificate_until, day);
});

test('R09 A pending stack deletion keeps the office active and its name intact', async () => {
  const h = await setup();
  const a = await h.prepare();
  await a.approve();
  h.aws.deleteOfficeStack = async () => {
    for (const stack of h.aws.stacks.values()) stack.status = 'DELETE_IN_PROGRESS';
  };
  await a.remove();
  assert.equal(await h.service.hasActiveOffices(), true);
  assert.equal(h.aws.dnsRecords.size, 1);
});

test('R10 Access removal links to the region where the grant stack was made', async () => {
  const h = await setup();
  const a = await h.prepare('first', '111122223333', 'eu-west-1');
  await a.approve();
  const { body } = await a.remove();
  assert.equal(new URL(body.access_removal_address).searchParams.get('region'), 'ap-south-1');
});

test('R11 An explicit password request in form help is refused', async () => {
  const h = await setup();
  const form = structuredClone((await h.store.getLatestTemplate('form', 'own-gmail')).template);
  form.fields[0].help = 'Please enter your password here.';
  await assert.rejects(h.service.registerTemplate(operator, { kind: 'form', template: form }),
    { type: 'secret-asked' });
});

test('R12 Declining a charge leaves the run waiting without any stack', async () => {
  const h = await setup();
  const a = await h.prepare();
  const { body } = await a.answer('make-office', null, false);
  assert.equal(body.waiting_for.step, 'make-office');
  assert.equal(h.aws.stacks.size, 0);
});
