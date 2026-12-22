// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { describe, it, expect, vi } from 'vitest';
import type { Pool } from 'pg';
import { createTestHarness } from '../helpers/in-memory-harness.js';
import { PostgresOrchStore } from '../../packages/service/dist/index.js';
import { uuidv7 } from '@lotus-orch/shared';

const operator = {role:'operator' as const,sub:'operator',email:'operator@example.com'};
const customer = {role:'customer' as const,sub:'sub-first',email:'first@example.com'};

describe('Production intent journal and recovery', () => {
  // Synthetic independent durable journal models rows across store restarts.
  function journal() {
    const rows = new Map<string,{completed:boolean;result:any;acknowledged:boolean}>();
    const query = vi.fn(async (sql:string,params:any[] = []) => {
      const key=params[0];
      if (sql.startsWith('INSERT INTO external_effects')) {
        if (rows.has(key)) return {rows:[]};
        rows.set(key,{completed:false,result:null,acknowledged:false}); return {rows:[{effect_key:key}]};
      }
      if (sql.startsWith('SELECT completed')) return {rows:rows.has(key)?[rows.get(key)]:[]};
      if (sql.startsWith('UPDATE external_effects SET completed')) {
        const row=rows.get(key)!;row.completed=true;row.result=JSON.parse(params[1]);return {rows:[]};
      }
      if (sql.startsWith('UPDATE external_effects SET acknowledged')) {
        rows.get(key)!.acknowledged=true;return {rows:[]};
      }
      if (sql.startsWith('DELETE FROM external_effects')) {rows.delete(key);return {rows:[]};}
      throw new Error('Unexpected SQL in fixture');
    });
    const make=()=>new PostgresOrchStore({query} as unknown as Pool);
    return {rows,query,make};
  }
  it('records an ambiguous operation and never blindly sends it again',async()=>{
    const h=journal();const action=vi.fn(async()=>{throw Error('network response lost');});
    await expect(h.make().externalEffect('ssm-1',action)).rejects.toMatchObject({status:503});
    await expect(h.make().externalEffect('ssm-1',action)).rejects.toMatchObject({status:503});
    expect(action).toHaveBeenCalledTimes(1);
    expect(h.rows.get('ssm-1')).toMatchObject({completed:false,acknowledged:false});
  });
  it('reconciles a lost response and reuses receipt after process restart',async()=>{
    const h=journal();const action=vi.fn(async()=>{throw Error('lost response');});
    await expect(h.make().externalEffect('ssm-2',action)).rejects.toThrow();
    const recovered=await h.make().externalEffect('ssm-2',action,async()=>({id:'command-42'}));
    expect(recovered).toEqual({id:'command-42'});
    expect(await h.make().externalEffect('ssm-2',action)).toEqual(recovered);
    expect(action).toHaveBeenCalledTimes(1);
    expect(h.rows.get('ssm-2')).toMatchObject({completed:true,acknowledged:true});
  });
  it('allows a definitive rejected operation to be retried',async()=>{
    const h=journal();
    const err=new Error('Denied');err.name='AccessDeniedException';
    await expect(h.make().externalEffect('denied',async()=>{throw err})).rejects.toThrow('Denied');
    expect(h.rows.has('denied')).toBe(false);
    expect(await h.make().externalEffect('denied',async()=>true)).toBe(true);
  });
  it('queues new work before HTTP dispatch and refreshes a stalled wake without touching waiting runs',async()=>{
    const h=createTestHarness();
    const tasks:any[]=[];
    (h.windmill as any).inline=false;
    (h.store as any).queueWindmill=async(task:unknown)=>{tasks.push(task)};
    await h.seedAllEightTemplates(operator);
    const {body}=await h.service.createCustomer(operator,uuidv7(),{name:'First',email:customer.email,workflow:'cloud-office'});
    await h.service.listCustomers(customer);
    const id=body.customer_guid;
    expect(h.windmill.starts).toBe(0);
    expect(tasks).toHaveLength(1);
    const initial=await h.store.progress(id);
    await h.store.saveProgress(id,{...initial,wakeAt:Date.now()-6*60000});
    await h.service.recoverStalled(id);
    expect(tasks).toHaveLength(2);
    expect((await h.store.progress(id)).wake).not.toBe(initial.wake);
    const run=(await h.store.getRun(id))!;
    await h.store.upsertRun({...run,status:'waiting'});
    await h.service.recoverStalled(id);
    expect(tasks).toHaveLength(2);
  });
  it('does not queue another operation when a fresh wake is working',async()=>{
    const h=createTestHarness();
    const tasks:any[]=[];
    (h.windmill as any).inline=false;
    (h.store as any).queueWindmill=async(task:unknown)=>{tasks.push(task)};
    await h.seedAllEightTemplates(operator);
    const {body}=await h.service.createCustomer(operator,uuidv7(),{name:'First',email:customer.email,workflow:'cloud-office'});
    await h.service.listCustomers(customer);
    await h.service.recoverStalled(body.customer_guid);
    expect(tasks).toHaveLength(1);
  });
});

describe('Partial teardown receipt',()=>{
  it('allows a decreasing set of resources but refuses another deployment or new resources',async()=>{
    const {verifyResumeState}=await import('../../packages/cli/dist/commands/bring-down.js');
    const before={lineage:'old',serial:10,resources:['a','b']};
    expect(()=>verifyResumeState(before,{lineage:'old',serial:11,resources:['a']})).not.toThrow();
    expect(()=>verifyResumeState(before,{lineage:'other',serial:11,resources:['a']})).toThrow();
    expect(()=>verifyResumeState(before,{lineage:'old',serial:11,resources:['a','c']})).toThrow();
  });
});
