// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { describe, expect, it } from 'vitest';
import { officeIsReady } from '../../packages/ui/src/lib/conversation-timeline';
import type { UiCustomerRecord, UiRunRecord, UiStepResult } from '../../packages/ui/src/lib/orch-client';

const owner: UiCustomerRecord = {
  customer_guid:'test-owner', name:'Example', email:'example@example.test', status:'ready',
  workflow:{id:'cloud-office',version:1}, step:null, run_status:'finished',
  office:{state:'ready',size:'low',region:'ap-south-1'}, invited_at:'',updated_at:'',
};
const step = (kind:UiStepResult['kind'],status:UiStepResult['status']):UiStepResult => ({
  id:kind, name:kind,kind,status,attempts:1,started_at:null,finished_at:null,reports:{},failure:null,
});
const finished: UiRunRecord = {
  customer_guid:owner.customer_guid,status:'finished',workflow:owner.workflow,waiting_for:null,
  steps:[step('say','done'),step('form','done'),step('provision','done'),step('script','done'),step('desktop','done')],
};

describe('Open my office readiness gate',()=>{
  it('allows only a completed workflow, a verified ready office and a completed desktop step',()=>{
    expect(officeIsReady(owner,finished)).toBe(true);
    expect(officeIsReady(undefined,finished)).toBe(false);
    expect(officeIsReady(owner,null)).toBe(false);
    expect(officeIsReady(owner,{...finished,customer_guid:'another-owner'})).toBe(false);
    expect(officeIsReady({...owner,run_status:'working'},finished)).toBe(false);
  });
  it.each(['onboarding','leaving','left'] as const)('denies a %s owner even if an old run was finished',status=>{
    expect(officeIsReady({...owner,status},finished)).toBe(false);
  });
  it.each(['none','making','installing','removed'] as const)('denies machine state %s',state=>{
    expect(officeIsReady({...owner,office:{...owner.office,state}},finished)).toBe(false);
  });
  it.each(['waiting','working','failed'] as const)('does not trust a ready office while workflow is %s',status=>{
    expect(officeIsReady(owner,{...finished,status})).toBe(false);
  });
  it.each(['pending','waiting','working','failed'] as const)('denies an unfinished %s step',status=>{
    expect(officeIsReady(owner,{...finished,steps:[...finished.steps,step('say',status)]})).toBe(false);
  });
  it('does not enable a desktop for a custom workflow that collected information but never created one',()=>{
    expect(officeIsReady(owner,{...finished,steps:[step('form','done')]})).toBe(false);
    expect(officeIsReady(owner,{...finished,steps:[]})).toBe(false);
  });
});
