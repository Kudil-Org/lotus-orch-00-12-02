// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { expect, test } from '@playwright/test';
import type { FormTemplate, WorkflowTemplate } from '@lotus-orch/shared';
import { createOrchHttpServer } from '../../packages/service/dist/index.js';
import { createTestHarness, makeTestJwt } from '../helpers/in-memory-harness.js';

test.describe('Standard UI Playwright E2E (A09-A12, A15, A18, A21-A22, A24, A32)', () => {
  test('renders dynamic forms, enforces client validation, keeps answers out of LiteLLM, supports operator view and custom templates', async ({
    page,
  }) => {
    const harness = createTestHarness();
    const opCaller = { sub: 'op-1', email: 'op@lotus.test', role: 'operator' as const };
    await harness.seedAllEightTemplates(opCaller);

    const c1 = await harness.service.createCustomer(opCaller, 'e2e-inv-1', {
      name: 'Playwright Owner',
      email: 'pw1@example.com',
      workflow: 'cloud-office',
    });
    const c1Jwt = makeTestJwt({ sub: 'sub-pw1', email: 'pw1@example.com' });
    const opJwt = makeTestJwt({ sub: 'op-1', email: 'op@lotus.test', groups: ['orch-operators'] });

    // Start Orch HTTP API server
    const apiServer = createOrchHttpServer(harness.router);
    await new Promise<void>((r) => apiServer.listen(0, '127.0.0.1', r));
    const apiPort = (apiServer.address() as AddressInfo).port;
    const apiBase = `http://127.0.0.1:${apiPort}`;

    // Start fake LiteLLM server that records EVERY model-bound payload for A12 verification
    const modelPayloads: string[] = [];
    const llmServer: Server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        modelPayloads.push(Buffer.concat(chunks).toString('utf8'));
        res.writeHead(200, {
          'content-type': 'application/json',
          'access-control-allow-origin': '*',
        });
        res.end(
          JSON.stringify({
            choices: [{ message: { role: 'assistant', content: 'Form submission noted.' } }],
          }),
        );
      });
    });
    await new Promise<void>((r) => llmServer.listen(0, '127.0.0.1', r));
    const llmPort = (llmServer.address() as AddressInfo).port;

    // Serve built UI dist + /orch-config.json pointing to apiBase & llmServer
    const uiDist = resolve(harness.repoRoot, 'packages/ui/dist');
    const fs = await import('node:fs');
    const path = await import('node:path');
    const uiServer: Server = createServer((req, res) => {
      const urlPath = (req.url ?? '/').split('?')[0] ?? '/';
      if (urlPath === '/orch-config.json') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            endpointUrl: apiBase,
            testMode: true,
            cognitoRegion: 'ap-south-1',
            cognitoUserPoolId: '',
            cognitoAppClientId: '',
            litellmEndpoint: `http://127.0.0.1:${llmPort}`,
          }),
        );
        return;
      }
      const rel = urlPath === '/' ? 'index.html' : urlPath.replace(/^\/+/, '');
      const full = path.join(uiDist, rel);
      const target =
        fs.existsSync(full) && fs.statSync(full).isFile() ? full : path.join(uiDist, 'index.html');
      const ext = path.extname(target);
      const ct =
        ext === '.html'
          ? 'text/html'
          : ext === '.js'
            ? 'application/javascript'
            : ext === '.css'
              ? 'text/css'
              : 'application/octet-stream';
      res.writeHead(200, { 'content-type': ct });
      res.end(fs.readFileSync(target));
    });
    await new Promise<void>((r) => uiServer.listen(0, '127.0.0.1', r));
    const uiPort = (uiServer.address() as AddressInfo).port;
    const uiUrl = `http://127.0.0.1:${uiPort}`;

    try {
      // A09-A10: Customer signs in and sees own-gmail form inline
      await page.goto(uiUrl);
      await page.fill('#bearer-token-input', c1Jwt);
      await page.click('[data-testid="signin-submit"]');

      await expect(page.getByTestId('form-card-own-gmail')).toBeVisible();
      await expect(page.getByTestId('header-open-office')).toBeDisabled();
      await expect(page.getByRole('heading', { name: 'Your own Gmail' })).toBeVisible();
      await expect(page.getByTestId('form-button-own-gmail')).toHaveAttribute(
        'href',
        'https://accounts.google.com/signup',
      );

      // A12 synthetic identifiable email must NEVER appear in LiteLLM payloads
      const secretMarkerEmail = 'synthetic-unique-marker-9981@gmail.com';
      await page.getByLabel('Message Lotus').fill(secretMarkerEmail);
      await page.getByLabel('Send message').click();
      await expect(page.getByTestId('current-question')).toContainText('only one who knows');
      await page.getByLabel('Message Lotus').fill('I do not understand. Please explain');
      await page.getByLabel('Send message').click();
      await expect.poll(()=>modelPayloads.length).toBeGreaterThan(0);
      await expect(page.getByText(/Say Yes only if that statement is true/)).toBeVisible();
      expect(modelPayloads.join('\n')).not.toContain(secretMarkerEmail);
      await page.getByLabel('Message Lotus').fill('okay');
      await page.getByLabel('Send message').click();
      await expect(page.getByText(/Please answer Yes or No/)).toBeVisible();
      await expect(page.getByTestId('current-question')).toContainText('only one who knows');
      await page.getByRole('button',{name:'Yes',exact:true}).click();
      await page.click('[data-testid="form-submit-own-gmail"]');

      // A21-style continuation onto own-aws-account
      await expect(page.getByTestId('form-card-own-aws-account')).toBeVisible();
      await page.getByRole('button',{name:'Review or fill the form manually'}).click();
      await page.check('#field-own-aws-account-ready');
      await page.check('#field-own-aws-account-mine');
      await page.click('[data-testid="form-submit-own-aws-account"]');

      // A11: 11-digit AWS account number refused client-side before leaving page
      await expect(page.getByTestId('form-card-grant-access')).toBeVisible();
      await page.getByRole('button',{name:'Review or fill the form manually'}).click();
      await page.fill('#field-grant-access-account', '12345678901');
      await page.check('#field-grant-access-done');
      await page.click('[data-testid="form-submit-grant-access"]');
      await expect(page.getByTestId('field-error-account')).toBeVisible();

      // Supply valid 12-digit account
      await page.fill('#field-grant-access-account', '111122223333');
      await page.click('[data-testid="form-submit-grant-access"]');

      // Choose office
      await expect(page.getByTestId('form-card-choose-office')).toBeVisible();
      await page.getByRole('button',{name:'Help me choose',exact:true}).click();
      await expect(page.getByTestId('current-question')).toContainText('mainly use your computer');
      await page.getByLabel('Message Lotus').fill('I run a dosa shop and use email');
      await page.getByLabel('Send message').click();
      await expect(page.getByTestId('current-question')).toContainText('Would you like Low');
      await page.getByRole('button',{name:'Yes, choose this',exact:true}).click();
      await expect(page.getByTestId('current-question')).toContainText('Where should');
      await page.getByRole('button',{name:'Mumbai',exact:true}).click();
      await page.click('[data-testid="form-submit-choose-office"]');

      // A15: Decline make-office
      await expect(page.getByTestId('consent-card-make-office')).toBeVisible();
      await page.click('[data-testid="consent-no"]');
      await expect(page.getByTestId('consent-note')).toBeVisible();

      // Approve make-office -> desktop ready -> open desktop inside conversation (A18)
      await page.click('[data-testid="consent-yes"]');
      await expect(page.getByTestId('header-open-office')).toBeEnabled({timeout:30000});
      await expect(page.getByTestId('desktop-iframe')).toHaveCount(0);
      await page.getByTestId('header-open-office').click();
      await expect(page.getByTestId('desktop-iframe')).toBeVisible();

      // Verify A12: NO LiteLLM request received the synthetic email or account number
      await page.getByLabel('Message Lotus').fill(`What is the backup schedule for ${secretMarkerEmail}, account 111122223333?`);
      await page.getByLabel('Send message').click();
      await expect.poll(() => modelPayloads.length).toBeGreaterThan(0);
      const joinedModelCalls = modelPayloads.join('\n');
      expect(modelPayloads.length).toBeGreaterThan(0);
      expect(joinedModelCalls).not.toContain(secretMarkerEmail);
      expect(joinedModelCalls).not.toContain('111122223333');

      // A22: Sign out, sign in as operator, verify operator view shows customer and NO desktop launch
      await page.click('[data-testid="sign-out-btn"]');
      await page.fill('#bearer-token-input', opJwt);
      await page.click('[data-testid="signin-submit"]');
      await page.getByLabel('Message Lotus').fill('Show all customers');
      await page.getByLabel('Send message').click();
      await expect(page.getByTestId('operator-customers-table')).toBeVisible();
      await expect(page.getByTestId('operator-customers-table')).toContainText('Playwright Owner');
      await expect(page.getByTestId('header-open-office')).toHaveCount(0);
      const initialJobs = harness.store.jobs.size;
      await page.getByLabel('Message Lotus').fill('Check the office of Playwright Owner');
      await page.getByLabel('Send message').click();
      await expect(page.getByTestId('operator-confirm-card')).toBeVisible();
      expect(harness.store.jobs.size).toBe(initialJobs);
      await page.getByRole('button', {name:'Cancel',exact:true}).click();
      expect(harness.store.jobs.size).toBe(initialJobs);
      await page.getByLabel('Message Lotus').fill('View report for pw1@example.com');
      await page.getByLabel('Send message').click();
      await expect(page.getByRole('heading',{name:/Office report/})).toBeVisible();
      await expect(page.getByTestId('historical-customers-table')).toContainText('Playwright Owner');
      expect(harness.store.jobs.size).toBe(initialJobs);
      await page.getByLabel('Message Lotus').fill('List templates');
      await page.getByLabel('Send message').click();
      await expect(page.getByRole('heading',{name:'Registered templates'})).toBeVisible();

      // A24: Register a new form & workflow and take a new customer through it with zero UI changes
      const customForm: FormTemplate = {
        schema_version: '1.0.0',
        id: 'business-profile',
        title: 'Tell us about your business',
        intro: 'Enter your company code.',
        button: null,
        fields: [
          {
            id: 'company',
            label: 'Company short code',
            kind: 'text',
            required: true,
            help: null,
            pattern: '^[A-Z]{3,8}$',
            choices: null,
          },
        ],
        send_label: 'Save profile',
      };
      await page.getByRole('button',{name:'Register template',exact:true}).click();
      await page.getByLabel('Template JSON').fill(JSON.stringify(customForm));
      await page.getByRole('button',{name:'Confirm registration'}).click();
      await expect(page.getByRole('heading',{name:'Template registered'})).toBeVisible();
      const customWf: WorkflowTemplate = {
        schema_version: '2.0.0',
        id: 'custom-intake',
        name: 'Custom Intake',
        starts: 'by-invitation',
        steps: [
          {
            id: 'ask-company',
            name: 'Company details',
            kind: 'form',
            says: 'Please share your company code.',
            form: 'business-profile',
            script: null,
            needs_yes: false,
            if_it_fails: 'stop',
            retries: 0,
          },
        ],
      };
      await harness.service.registerTemplate(opCaller, { kind: 'workflow', template: customWf });
      // Request invitation in chat; PII is handled in the local confirmation form.
      await page.getByLabel('Message Lotus').fill('Invite Third Customer with email pw3@example.com workflow custom-intake');
      await page.getByLabel('Send message').click();
      await expect(page.getByTestId('operator-invite-form')).toBeVisible();
      expect([...harness.store.customers.values()].some(c=>c.email==='pw3@example.com')).toBe(false);
      await expect(page.getByTestId('invite-name-input')).toHaveValue('Third Customer');
      await expect(page.getByTestId('invite-email-input')).toHaveValue('pw3@example.com');
      await expect(page.getByTestId('invite-workflow-input')).toHaveValue('custom-intake');
      await page.getByLabel('Message Lotus').fill('okay');
      await page.getByLabel('Send message').click();
      await expect(page.getByTestId('operator-invite-form')).toBeVisible();
      expect([...harness.store.customers.values()].some(c=>c.email==='pw3@example.com')).toBe(false);
      await page.getByLabel('Message Lotus').fill('Send invite');
      await page.getByLabel('Send message').click();
      await expect(page.getByRole('heading',{name:'Invitation created',exact:true})).toBeVisible();
      const afterInvite = harness.store.customers.size;
      await page.getByLabel('Message Lotus').fill('Send invite');
      await page.getByLabel('Send message').click();
      await expect(page.getByText(/There is no pending invitation/)).toBeVisible();
      await expect(page.locator('[data-streaming="true"]')).toHaveCount(0);
      expect(harness.store.customers.size).toBe(afterInvite);
      expect(modelPayloads.join('\n')).not.toContain('pw3@example.com');
      expect(modelPayloads.join('\n')).not.toContain('Playwright Owner');
      expect(modelPayloads.join('\n')).not.toContain('pw1@example.com');
      const c3Jwt = makeTestJwt({ sub: 'sub-pw3', email: 'pw3@example.com' });

      await page.click('[data-testid="sign-out-btn"]');
      await page.fill('#bearer-token-input', c3Jwt);
      await page.click('[data-testid="signin-submit"]');
      await expect(page.getByTestId('form-card-business-profile')).toBeVisible();
      await expect(page.getByTestId('current-question')).toContainText('Company short code');
      await page.getByLabel('Message Lotus').fill('LOTUSAI');
      await page.getByLabel('Send message').click();
      await expect(page.getByTestId('current-question')).toContainText('Review your answers');
      await page.click('[data-testid="form-submit-business-profile"]');
      await expect(page.getByTestId('form-card-business-profile')).toHaveCount(0);
      await expect(page.getByTestId('header-open-office')).toBeDisabled();
    } finally {
      apiServer.close();
      llmServer.close();
      uiServer.close();
    }
  });
});
