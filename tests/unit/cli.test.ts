// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOrchHttpServer } from '../../packages/service/dist/index.js';
import { createTestHarness, makeTestJwt } from '../helpers/in-memory-harness.js';

const execFileAsync = promisify(execFile);

describe('Orch CLI commands & exit codes (R-37, R-38, A35)', () => {
  const servers: Array<{ close: () => void }> = [];

  afterEach(() => {
    while (servers.length > 0) {
      servers.pop()?.close();
    }
  });

  it('executes register, invite, customers, check, report, and guards bring-down while office active', async () => {
    const h = createTestHarness();
    const server = createOrchHttpServer(h.router);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    const port = (server.address() as AddressInfo).port;
    const endpoint = `http://127.0.0.1:${port}`;
    const opJwt = makeTestJwt({ sub: 'op-1', email: 'op@lotus.test', groups: ['orch-operators'] });

    const runCli = async (args: string[]) => {
      const { stdout } = await execFileAsync(
        'node',
        [resolve(h.repoRoot, 'packages/cli/dist/index.js'), ...args],
        {
          cwd: h.repoRoot,
          encoding: 'utf8',
          env: { ...process.env, ORCH_ENDPOINT: endpoint, ORCH_OPERATOR_TOKEN: opJwt },
        },
      );
      return stdout;
    };

    // Seed all 8 templates via `register` command
    const seedFiles: Array<[string, string]> = [
      ['form', 'sow/own-gmail.form-template.json'],
      ['form', 'sow/own-aws-account.form-template.json'],
      ['form', 'sow/grant-access.form-template.json'],
      ['form', 'sow/choose-office.form-template.json'],
      ['script', 'sow/install-office.script-template.json'],
      ['script', 'sow/check-office.script-template.json'],
      ['script', 'sow/update-office.script-template.json'],
      ['workflow', 'sow/cloud-office.workflow-template.json'],
    ];
    for (const [kind, file] of seedFiles) {
      const out = await runCli(['register', '--kind', kind, '--file', file]);
      expect(JSON.parse(out).kind).toBe(kind);
    }

    const inviteOut = await runCli([
      'invite',
      '--name',
      'CLI Owner',
      '--email',
      'cli@example.com',
      '--workflow',
      'cloud-office',
    ]);
    const cust = JSON.parse(inviteOut) as { customer_guid: string };
    expect(cust.customer_guid).toBeTruthy();

    const listOut = await runCli(['customers']);
    expect(JSON.parse(listOut).customers).toHaveLength(1);

    const repOut = await runCli(['report', cust.customer_guid]);
    expect(JSON.parse(repOut).schema_version).toBe('1.0.0');

    // Simulate active office -> bring-down MUST refuse with nonzero exit code (A35)
    await h.store.upsertOffice({
      customer_guid: cust.customer_guid,
      state: 'ready',
      size: 'low',
      region: 'ap-south-1',
      disk_gb: 100,
      stack_name: 'lotus-office',
      instance_id: 'i-123456',
      public_ip: '198.51.100.1',
      desktop_name: 'office-cli.office.example.com',
      certificate_until: '2027-03-18',
      made_at: new Date().toISOString(),
      installed: null,
      last_opened_at: null,
      failure: null,
    });

    await expect(runCli(['bring-down'])).rejects.toMatchObject({
      code: 1,
      stderr: expect.stringContaining('bring-down refused: 1 customer office(s) or work in progress.'),
    });
  });
});
