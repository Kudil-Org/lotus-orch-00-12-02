// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Pool } from 'pg';
import { detectSecretAskedInForm, isAccessGrantForm, isOfficeChoiceForm, uuidv7, type FormTemplate } from '@lotus-orch/shared';
import { normalizeGatewayEvent, validGatewayClaims } from '../../packages/service/src/lambda.js';
import { modelCompletionUrl, modelRequest } from '../../packages/ui/src/lib/litellm.js';
import { PostgresOrchStore } from '../../packages/service/src/store/postgres-store.js';
import { RealAwsGateway } from '../../packages/service/src/aws/gateway.js';
import { createTestHarness } from '../helpers/in-memory-harness.js';

const op={role:'operator' as const,sub:'operator',email:'op@example.test'};
const customer={role:'customer' as const,sub:'sub-first',email:'first@example.com'};
const form=(id:string)=>JSON.parse(readFileSync(new URL(`../../sow/${id}.form-template.json`,import.meta.url),'utf8')) as FormTemplate;
const fakeCreds={accessKeyId:'synthetic',secretAccessKey:'synthetic',sessionToken:'synthetic'};

describe('Final audit regression: validation and gateway boundary',()=>{
  it.each(['We never ask for your password, but enter your password here.', 'Never ask for its password please enter your password now.', 'We do not request a security key; then paste your recovery phrase.', 'Give your 2FA code.'])('refuses secret mixed with a prohibition: %s',text=>{
    const f=form('own-gmail');f.fields[0]!.help=text;
    expect(detectSecretAskedInForm(f)).not.toBeNull();
  });
  it('keeps supplier safe ownership wording acceptable and detects disguised field IDs',()=>{
    const f=form('own-gmail');expect(detectSecretAskedInForm(f)).toBeNull();
    f.fields[0]!.id='password_text';expect(detectSecretAskedInForm(f)).not.toBeNull();
  });
  it('recognizes renamed forms by structural roles and rejects incomplete choices',()=>{
    const grant=form('grant-access');grant.id='access-v2';expect(isAccessGrantForm(grant)).toBe(true);
    const choose=form('choose-office');choose.id='office-v2';expect(isOfficeChoiceForm(choose)).toBe(true);
    choose.fields[0]!.choices!.pop();expect(isOfficeChoiceForm(choose)).toBe(false);
  });
  it('normalizes REST proxy events, case-insensitive signature/origin and query parameters without altering body',()=>{
    const result=normalizeGatewayEvent({httpMethod:'POST',path:'/office/orch/step-results',queryStringParameters:{x:'a b'},headers:{'X-Orch-Signature':'signature','X-Orch-Origin':'origin'},body:'{ \"x\": 1 }',requestContext:{}});
    expect(result.rawPath).toBe('/office/orch/step-results');expect(result.headers?.['x-orch-signature']).toBe('signature');
    expect(result.rawQueryString).toBe('x=a+b');expect(result.body).toBe('{ \"x\": 1 }');
  });
  it('requires the expected issuer, approved client, nonexpired ID token and subject',()=>{
    const now=1000000; const claims={iss:'issuer',aud:'portal',sub:'uuid',token_use:'id',exp:2000};
    expect(validGatewayClaims(claims,'issuer',['portal','operator'],now)).toBe(true);
    for(const altered of [{aud:'other'},{iss:'other'},{token_use:'access'},{exp:1000},{sub:''}])
      expect(validGatewayClaims({...claims,...altered},'issuer',['portal','operator'],now)).toBe(false);
  });
  it('fixes model, limits tokens, and discards provider overrides',()=>{
    const messages=[{role:'user' as const,content:'Hello'}];
    expect(modelRequest('approved',messages,[])).toEqual({model:'approved',messages,max_tokens:1024,stream:false});
    expect(()=>modelRequest('approved',[{role:'user',content:'password=syntheticSecret1234'}],[])).toThrow();
    expect(modelCompletionUrl('https://model.example.test/v1')).toBe('https://model.example.test/v1/chat/completions');
    for(const endpoint of ['http://model.example.test','https://user:pass@model.example.test','https://model.example.test/?key=x','http://127.0.0.1:1234'])
      expect(()=>modelCompletionUrl(endpoint)).toThrow();
    expect(modelCompletionUrl('http://127.0.0.1:1234',true)).toBe('http://127.0.0.1:1234/v1/chat/completions');
  });
  it('reports an in-progress stack as making, not a broken machine',async()=>{
    const gateway=new RealAwsGateway({providerRegion:'us-east-1',cognitoUserPoolId:'synthetic',route53ZoneId:'synthetic'});
    vi.spyOn(gateway,'verifyCustomerAccess').mockResolvedValue({ok:true,actualAccountId:'111122223333',credentials:fakeCreds});
    vi.spyOn(gateway,'describeOfficeStack').mockResolvedValue({exists:true,status:'CREATE_IN_PROGRESS',statusReason:null,machineId:null,machineAddress:null,owner:'owner'});
    expect(await gateway.inspectOfficeFresh('111122223333','ext','us-east-1','stack',null,'owner')).toMatchObject({machineState:'making',failure:null});
  });
  it('uses a distinct journal connection for effect intent and acknowledges on the transaction connection',async()=>{
    const transactionQuery=vi.fn(async()=>({rows:[]}));
    const journalQuery=vi.fn(async(sql:string)=>({rows:sql.startsWith('INSERT')?[{effect_key:'receipt'}]:[]}));
    const store=new PostgresOrchStore({query:transactionQuery} as unknown as Pool,{query:journalQuery} as unknown as Pool);
    expect(await store.externalEffect('receipt',async()=>({id:'result'}))).toEqual({id:'result'});
    expect(journalQuery).toHaveBeenCalledTimes(2);expect(transactionQuery).toHaveBeenCalledTimes(1);
    expect(transactionQuery.mock.calls[0]?.[0]).toContain('acknowledged=true');
  });
});

async function prepare() {
  const h=createTestHarness();await h.seedAllEightTemplates(op);
  const {body}=await h.service.createCustomer(op,uuidv7(),{name:'First',email:customer.email,workflow:'cloud-office'});
  const id=body.customer_guid;
  await h.service.listCustomers(customer);
  const answer=(step:string,answers:Record<string,string|boolean>|null,yes:boolean|null=null)=>h.service.answerStep(customer,id,uuidv7(),{step,answers,yes});
  await answer('own-gmail',{address:'first@gmail.com',mine:true});
  await answer('own-aws-account',{ready:true,mine:true});
  await answer('grant-access',{account:'111122223333',done:true});
  await answer('choose-office',{size:'low',region:'ap-south-1'});
  return {h,id,answer};
}

describe('Final audit regression: lifecycle',()=>{
  it('grants a fresh bounded retry allowance after continue while keeping cumulative attempts',async()=>{
    const {h,id,answer}=await prepare();const original=h.aws.getSsmCommandResult.bind(h.aws);
    let fail=true;
    h.aws.getSsmCommandResult=async (...args)=>{
      const result=await original(...args);
      if (fail && result.stdout.includes('disk_used_percent=')) return {...result,status:'Failed',stdout:''};
      return result;
    };
    await answer('make-office',null,true);
    expect((await h.service.getRun(customer,id)).steps.find(s=>s.id==='check-office')?.attempts).toBe(3);
    await h.service.continueRun(op,id,uuidv7());
    expect((await h.service.getRun(customer,id)).steps.find(s=>s.id==='check-office')?.attempts).toBe(6);
    fail=false;await h.service.continueRun(op,id,uuidv7());
    expect((await h.service.getRun(customer,id)).status).toBe('finished');
  });
  it('rejects an overlong installer version before writing ready state',async()=>{
    const {h,id,answer}=await prepare();const original=h.aws.getSsmCommandResult.bind(h.aws);
    h.aws.getSsmCommandResult=async (...args)=>{const result=await original(...args);return {...result,stdout:result.stdout.replace(/^chrome=.*$/m,'chrome=1'+'a'.repeat(45))};};
    await answer('make-office',null,true);
    expect((await h.store.getOffice(id))?.state).not.toBe('ready');
  });
});

describe('Final audit regression: Windmill v2 coordinator and pinned Lambda SDK', () => {
  function signStepReport(secret: string, bodyObj: Record<string, unknown>) {
    const rawBody = JSON.stringify(bodyObj);
    const sig = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
    return { rawBody, sig };
  }

  async function postStepResult(
    h: ReturnType<typeof createTestHarness>,
    bodyObj: Record<string, unknown>,
  ) {
    const { rawBody, sig } = signStepReport(h.auth.hmacSecret, bodyObj);
    return h.router.handle({
      method: 'POST',
      path: '/office/orch/step-results',
      query: {},
      headers: { 'content-type': 'application/json', 'x-orch-signature': sig },
      rawBody,
    });
  }

  it('executes non-inline Windmill v2 coordinator transitions (next/execute/poll/retry/ask-again/stop), rejects invalid decisions, and handles duplicate callbacks', async () => {
    const h = createTestHarness();
    const queued: any[] = [];
    (h.windmill as any).inline = false;
    (h.store as any).queueWindmill = async (task: unknown) => {
      queued.push(task);
    };
    await h.seedAllEightTemplates(op);
    const { body } = await h.service.createCustomer(op, uuidv7(), {
      name: 'Coordinator Customer',
      email: customer.email,
      workflow: 'cloud-office',
    });
    const id = body.customer_guid;
    await h.service.listCustomers(customer);
    expect(queued).toHaveLength(1);

    const runFormStep = async (
      taskIndex: number,
      stepId: string,
      answers: Record<string, string | boolean>,
    ) => {
      const wake = queued[taskIndex].payload.wake as string;
      const after = createHmac('sha256', h.auth.hmacSecret).update('resume:' + wake).digest('hex');
      const waited = await postStepResult(h, {
        customer_guid: id,
        step: stepId,
        status: 'waiting',
        reports: { purpose: 'step', wake, after, resume0: `https://windmill.local/resume/${stepId}` },
        failure: null,
      });
      expect(waited.status).toBe(200);
      await h.service.answerStep(customer, id, uuidv7(), { step: stepId, answers, yes: null });
      const resumed = await postStepResult(h, {
        customer_guid: id,
        step: stepId,
        status: 'done',
        reports: { purpose: 'step', coordinator: 'v2', wake: after },
        failure: null,
      });
      expect(resumed.status).toBe(200);
      expect(resumed.headers['x-orch-work-outcome']).toBe('done:0');
      const committed = await postStepResult(h, {
        customer_guid: id,
        step: stepId,
        status: 'done',
        reports: { purpose: 'step', coordinator: 'v2', wake: after, transition: 'next' },
        failure: null,
      });
      expect(committed.status).toBe(200);
      return after;
    };

    // Step 0: welcome (say) -> working => done:0 -> commit 'next' + duplicate replay
    const wake0 = queued[0].payload.wake as string;
    const step0Work = await postStepResult(h, {
      customer_guid: id,
      step: 'welcome',
      status: 'working',
      reports: { purpose: 'step', coordinator: 'v2', wake: wake0 },
      failure: null,
    });
    expect(step0Work.status).toBe(200);
    expect(step0Work.headers['x-orch-work-outcome']).toBe('done:0');

    // Invalid transition decision must be rejected with 400
    const badTransition = await postStepResult(h, {
      customer_guid: id,
      step: 'welcome',
      status: 'done',
      reports: { purpose: 'step', coordinator: 'v2', wake: wake0, transition: 'stop' },
      failure: null,
    });
    expect(badTransition.status).toBe(400);

    const commit0 = await postStepResult(h, {
      customer_guid: id,
      step: 'welcome',
      status: 'done',
      reports: { purpose: 'step', coordinator: 'v2', wake: wake0, transition: 'next' },
      failure: null,
    });
    expect(commit0.status).toBe(200);
    const afterStep0StartIdx = queued.length - 1;
    expect(queued[afterStep0StartIdx].payload.start_step_index).toBe(1);

    // Duplicate callback replay after wake0 moved on returns 200 acknowledged without scheduling again
    const countBeforeDup = queued.length;
    const duplicate0 = await postStepResult(h, {
      customer_guid: id,
      step: 'welcome',
      status: 'done',
      reports: { purpose: 'step', coordinator: 'v2', wake: wake0, transition: 'next' },
      failure: null,
    });
    expect(duplicate0.status).toBe(200);
    expect(JSON.parse(duplicate0.body)).toEqual({ received: true });
    expect(queued).toHaveLength(countBeforeDup);

    // Steps 1 & 2: own-gmail, own-aws-account (queued tasks filter to 'start' only because answerStep queues a 'resume' entry)
    const startTasks = () => queued.filter((t) => t.type === 'start');
    const latestStartIdx = () => queued.findLastIndex((t) => t.type === 'start');

    await runFormStep(latestStartIdx(), 'own-gmail', { address: 'coord@gmail.com', mine: true });
    await runFormStep(latestStartIdx(), 'own-aws-account', { ready: true, mine: true });
    // Step 3: grant-access with ungranted account -> check-access fails -> ask-again
    await runFormStep(latestStartIdx(), 'grant-access', { account: '000000000000', done: true });

    const checkAccessWake = queued[latestStartIdx()].payload.wake as string;
    const checkFail = await postStepResult(h, {
      customer_guid: id,
      step: 'check-access',
      status: 'working',
      reports: { purpose: 'step', coordinator: 'v2', wake: checkAccessWake },
      failure: null,
    });
    expect(checkFail.status).toBe(200);
    expect(checkFail.headers['x-orch-work-outcome']).toBe('failed:1');

    // Refuses non-matching transition ('retry' on an ask-again step)
    const wrongRetry = await postStepResult(h, {
      customer_guid: id,
      step: 'check-access',
      status: 'failed',
      reports: { purpose: 'step', coordinator: 'v2', wake: checkAccessWake, transition: 'retry' },
      failure: null,
    });
    expect(wrongRetry.status).toBe(400);

    // Committing 'ask-again' routes back to grant-access (index 3)
    const askAgain = await postStepResult(h, {
      customer_guid: id,
      step: 'check-access',
      status: 'failed',
      reports: { purpose: 'step', coordinator: 'v2', wake: checkAccessWake, transition: 'ask-again' },
      failure: null,
    });
    expect(askAgain.status).toBe(200);
    expect(startTasks().at(-1).payload.start_step_index).toBe(3);

    // Complete grant-access with valid account -> check-access passes -> choose-office
    await runFormStep(latestStartIdx(), 'grant-access', { account: '111122223333', done: true });
    const checkOkWake = queued[latestStartIdx()].payload.wake as string;
    const checkOk = await postStepResult(h, {
      customer_guid: id,
      step: 'check-access',
      status: 'working',
      reports: { purpose: 'step', coordinator: 'v2', wake: checkOkWake },
      failure: null,
    });
    expect(checkOk.headers['x-orch-work-outcome']).toBe('done:0');
    await postStepResult(h, {
      customer_guid: id,
      step: 'check-access',
      status: 'done',
      reports: { purpose: 'step', coordinator: 'v2', wake: checkOkWake, transition: 'next' },
      failure: null,
    });
    await runFormStep(latestStartIdx(), 'choose-office', { size: 'low', region: 'ap-south-1' });

    // Step 6: make-office (needs_yes: true) -> wait -> yes -> resume gets approved:0 -> execute -> poll -> done -> next
    const makeWaitWake = queued[latestStartIdx()].payload.wake as string;
    const makeAfter = createHmac('sha256', h.auth.hmacSecret).update('resume:' + makeWaitWake).digest('hex');
    await postStepResult(h, {
      customer_guid: id,
      step: 'make-office',
      status: 'waiting',
      reports: { purpose: 'step', wake: makeWaitWake, after: makeAfter, resume0: 'https://windmill.local/resume/make' },
      failure: null,
    });
    await h.service.answerStep(customer, id, uuidv7(), { step: 'make-office', answers: null, yes: true });
    const makeApproved = await postStepResult(h, {
      customer_guid: id,
      step: 'make-office',
      status: 'done',
      reports: { purpose: 'step', coordinator: 'v2', wake: makeAfter },
      failure: null,
    });
    expect(makeApproved.headers['x-orch-work-outcome']).toBe('approved:0');
    await postStepResult(h, {
      customer_guid: id,
      step: 'make-office',
      status: 'working',
      reports: { purpose: 'step', coordinator: 'v2', wake: makeAfter, transition: 'execute' },
      failure: null,
    });

    let provisionOutcome = '';
    for (let poll = 0; poll < 5; poll++) {
      const makePollWake = queued[latestStartIdx()].payload.wake as string;
      const makePoll = await postStepResult(h, {
        customer_guid: id,
        step: 'make-office',
        status: 'working',
        reports: { purpose: 'step', coordinator: 'v2', wake: makePollWake },
        failure: null,
      });
      provisionOutcome = makePoll.headers['x-orch-work-outcome'] ?? '';
      if (provisionOutcome === 'pending:0') {
        await postStepResult(h, {
          customer_guid: id,
          step: 'make-office',
          status: 'working',
          reports: { purpose: 'step', coordinator: 'v2', wake: makePollWake, transition: 'poll' },
          failure: null,
        });
        expect(startTasks().at(-1).payload.delay).toBe(60);
      } else {
        expect(provisionOutcome).toBe('done:0');
        await postStepResult(h, {
          customer_guid: id,
          step: 'make-office',
          status: 'done',
          reports: { purpose: 'step', coordinator: 'v2', wake: makePollWake, transition: 'next' },
          failure: null,
        });
        break;
      }
    }
    expect(provisionOutcome).toBe('done:0');

    // Step 7: check-office (if_it_fails: retry, retries: 2) -> fail 1 & 2 commit 'retry', fail 3 commits 'stop'
    const originalSsm = h.aws.getSsmCommandResult.bind(h.aws);
    h.aws.getSsmCommandResult = async (...args) => {
      const res = await originalSsm(...args);
      if (res.stdout.includes('disk_used_percent=')) return { ...res, status: 'Failed', stdout: '' };
      return res;
    };
    const runCheckFailureAttempt = async (attempt: number, transition: 'retry' | 'stop') => {
      const sendWake = queued[latestStartIdx()].payload.wake as string;
      const sendWork = await postStepResult(h, {
        customer_guid: id,
        step: 'check-office',
        status: 'working',
        reports: { purpose: 'step', coordinator: 'v2', wake: sendWake },
        failure: null,
      });
      expect(sendWork.headers['x-orch-work-outcome']).toBe('pending:0');
      const pollCommit = await postStepResult(h, {
        customer_guid: id,
        step: 'check-office',
        status: 'working',
        reports: { purpose: 'step', coordinator: 'v2', wake: sendWake, transition: 'poll' },
        failure: null,
      });
      expect(pollCommit.status).toBe(200);

      const obsWake = queued[latestStartIdx()].payload.wake as string;
      const obsWork = await postStepResult(h, {
        customer_guid: id,
        step: 'check-office',
        status: 'working',
        reports: { purpose: 'step', coordinator: 'v2', wake: obsWake },
        failure: null,
      });
      expect(obsWork.headers['x-orch-work-outcome']).toBe(`failed:${attempt}`);
      const commit = await postStepResult(h, {
        customer_guid: id,
        step: 'check-office',
        status: 'failed',
        reports: { purpose: 'step', coordinator: 'v2', wake: obsWake, transition },
        failure: null,
      });
      expect(commit.status).toBe(200);
    };
    await runCheckFailureAttempt(1, 'retry');
    await runCheckFailureAttempt(2, 'retry');
    await runCheckFailureAttempt(3, 'stop');
    expect((await h.service.getRun(customer, id)).status).toBe('failed');
  });

  it('pins @aws-sdk/client-lambda explicitly in package.json and static imports in lambda.ts', () => {
    const pkg = JSON.parse(readFileSync(new URL('../../packages/service/package.json', import.meta.url), 'utf8')) as {
      dependencies: Record<string, string>;
    };
    expect(pkg.dependencies['@aws-sdk/client-lambda']).toMatch(/^\d+\.\d+\.\d+$/);
    const lambdaSrc = readFileSync(new URL('../../packages/service/src/lambda.ts', import.meta.url), 'utf8');
    expect(lambdaSrc).toContain("from '@aws-sdk/client-lambda'");
    expect(lambdaSrc).not.toContain('runtimeRequire(');
  });

  it('normalizes Windmill resume URLs to origin-free paths and fixes Windmill 1.914 workspace bootstrap', () => {
    const flow = JSON.parse(
      readFileSync(new URL('../../windmill/orch_workflow_runner.flow.json', import.meta.url), 'utf8'),
    ) as {
      value: { modules: Array<{ id: string; value?: { branches?: Array<{ modules: Array<{ id: string; value: { content: string } }> }> } }> };
    };
    const branch = flow.value.modules.find((m) => m.id === 'dispatch')!.value!.branches![0]!;
    const awaitMod = branch.modules.find((m) => m.id === 'await_customer')!;
    expect(awaitMod.value.content).toContain('parsed.pathname+parsed.search');

    const bootstrap = readFileSync(new URL('../../scripts/bootstrap.sh', import.meta.url), 'utf8');
    expect(bootstrap).toContain(`workspaces/create '{"id":"orch","name":"orch"}'`);
    expect(bootstrap).not.toContain(`"username":"admin"`);
    expect(bootstrap).toContain('--scale windmill_worker=1');
  });
});
