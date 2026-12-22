// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { describe, it, expect, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { uuidv7 } from '@lotus-orch/shared';
import {
  PostgresOrchStore,
  validateInvitationDelivery,
  ClickHouseEventSink,
} from '../../packages/service/dist/index.js';
import { assertNoActiveOffices } from '../../packages/cli/dist/commands/bring-down.js';
import { createTestHarness, makeTestJwt } from '../helpers/in-memory-harness.js';
import type { CustomerRecord } from '@lotus-orch/shared';
import type { Pool } from 'pg';

const operator = { sub: 'op', role: 'operator' as const, email: 'operator@example.test' };
const owner = { sub: 'owner', email: 'owner@example.test' };

describe('Provider lifecycle and invitation safety', () => {
  it('locks the provider lifecycle before customer state and releases on success', async () => {
    const trace: string[] = [];
    const client = {
      query: vi.fn(async (sql: string) => {
        trace.push(sql);
        return { rows: [{ frozen: false }] };
      }),
      release: vi.fn(),
    };
    const store = new PostgresOrchStore({ connect: async () => client } as unknown as Pool);
    await store.atomic('customer', async () => expect(await store.isTeardownFrozen()).toBe(false));
    expect(trace).toEqual([
      'BEGIN',
      "SET LOCAL lock_timeout = '3s'",
      "SELECT pg_advisory_xact_lock_shared(hashtextextended('orch:provider-teardown', 0))",
      'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',
      'SELECT frozen FROM provider_lifecycle WHERE singleton=true',
      'COMMIT',
    ]);
    expect(client.release).toHaveBeenCalledOnce();
    const gate = readFileSync(new URL('../../scripts/guard-teardown.sql', import.meta.url), 'utf8');
    expect(gate).toContain("pg_advisory_xact_lock(hashtextextended('orch:provider-teardown', 0))");
    expect(gate.indexOf('pg_advisory_xact_lock')).toBeLessThan(gate.indexOf('FROM offices'));
    expect(gate.indexOf('FROM offices')).toBeLessThan(gate.indexOf('SET frozen=true'));
  });
  it('fails closed if lifecycle row is missing', async () => {
    const client = { query: vi.fn(async () => ({ rows: [] })), release: vi.fn() };
    const store = new PostgresOrchStore({ connect: async () => client } as unknown as Pool);
    await expect(store.atomic('customer', () => store.isTeardownFrozen())).rejects.toThrow(
      'lifecycle gate is missing',
    );
    expect(client.query).toHaveBeenLastCalledWith('ROLLBACK');
    expect(client.release).toHaveBeenCalledOnce();
  });
  it('refuses new runs, invitations, and machine callbacks while allowing operator inspection', async () => {
    const h = createTestHarness();
    await h.seedAllEightTemplates(operator);
    const invite = await h.service.createCustomer(operator, uuidv7(), {
      name: 'Owner',
      email: owner.email,
      workflow: 'cloud-office',
    });
    const op = makeTestJwt({ sub: operator.sub, email: operator.email, groups: ['orch-operators'] });
    const cust = makeTestJwt(owner);
    const request = (method: string, path: string, token?: string) =>
      h.router.handle({
        method,
        path: '/office/orch/' + path,
        rawBody: '{}',
        query: {},
        headers: token ? { authorization: 'Bearer ' + token } : {},
        teardownFrozen: true,
      });
    expect((await request('GET', 'customers', cust)).status).toBe(503);
    expect(await h.store.getRun(invite.body.customer_guid)).toBeNull();
    expect((await request('POST', 'customers', op)).status).toBe(503);
    expect((await request('POST', 'step-results')).status).toBe(503);
    expect((await request('POST', 'desktop-tokens')).status).toBe(503);
    expect((await request('GET', 'customers', op)).status).toBe(200);
    expect((await request('GET', 'templates', op)).status).toBe(200);
    expect((await request('GET', 'customers')).status).toBe(401);
  });
  it.each([
    ['ready', 'none', null],
    ['leaving', 'removed', null],
    ['onboarding', 'making', 'waiting'],
    ['onboarding', 'installing', 'failed'],
    ['onboarding', 'none', 'working'],
  ])('blocks teardown for customer %s office %s run %s', (status, state, run_status) => {
    expect(() =>
      assertNoActiveOffices([{ status, office: { state }, run_status } as CustomerRecord]),
    ).toThrow('bring-down refused');
  });
  it('allows completed exits and inactive invitations through the preliminary guard', () => {
    const customers = [
      { status: 'left', office: { state: 'removed' }, run_status: 'finished' },
      { status: 'invited', office: { state: 'none' }, run_status: null },
    ] as CustomerRecord[];
    expect(() => assertNoActiveOffices(customers)).not.toThrow();
    expect(() => assertNoActiveOffices(undefined as unknown as CustomerRecord[])).toThrow();
  });
  it('refuses missing credentials placeholders and a lookalike portal in email templates', () => {
    const portal = 'https://portal.example.test';
    const config = (EmailMessage: string) => ({
      AdminCreateUserConfig: { InviteMessageTemplate: { EmailMessage } },
    });
    expect(() => validateInvitationDelivery(undefined, portal)).toThrow('Configure the Cognito invitation');
    expect(() =>
      validateInvitationDelivery(
        config('<a href="https://portal.example.test.attacker.test/">Open</a> {username} {####}'),
        portal,
      ),
    ).toThrow();
    expect(() =>
      validateInvitationDelivery(
        config('<a href="https://portal.example.test/">Open</a> {username}'),
        portal,
      ),
    ).toThrow();
    expect(() =>
      validateInvitationDelivery(
        config('<a href="https://portal.example.test/">Open</a> {username} {####}'),
        portal,
      ),
    ).not.toThrow();
  });
  it('reconciles an outbox retry without reinserting an already delivered event', async () => {
    const h = createTestHarness();
    const row = { event_guid: uuidv7() };
    const fakeStore = { flush: async (send: (row: typeof fixture) => Promise<void>) => send(row) };
    const fixture = row;
    const fetcher = vi
      .fn()
      .mockResolvedValueOnce(new Response('1\n'))
      .mockResolvedValueOnce(new Response('0\n'))
      .mockResolvedValueOnce(new Response(''));
    vi.stubGlobal('fetch', fetcher);
    try {
      const sink = new ClickHouseEventSink(
        'http://clickhouse.test',
        'orch',
        'test',
        h.registry,
        fakeStore as unknown as PostgresOrchStore,
      );
      await sink.flush();
      expect(fetcher).toHaveBeenCalledTimes(1);
      await sink.flush();
      expect(fetcher).toHaveBeenCalledTimes(3);
      expect(fetcher.mock.calls[2]?.[1]?.method).toBe('POST');
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
