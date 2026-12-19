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
      const target = fs.existsSync(full) && fs.statSync(full).isFile() ? full : path.join(uiDist, 'index.html');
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
      await expect(page.getByRole('heading', { name: 'Your own Gmail' })).toBeVisible();
      await expect(page.getByTestId('form-button-own-gmail')).toHaveAttribute(
        'href',
        'https://accounts.google.com/signup',
      );

      // A12 synthetic identifiable email must NEVER appear in LiteLLM payloads
      const secretMarkerEmail = 'synthetic-unique-marker-9981@gmail.com';
      await page.fill('#field-own-gmail-address', secretMarkerEmail);
      await page.check('#field-own-gmail-mine');
      await page.click('[data-testid="form-submit-own-gmail"]');

      // A21-style continuation onto own-aws-account
      await expect(page.getByTestId('form-card-own-aws-account')).toBeVisible();
      await page.check('#field-own-aws-account-ready');
      await page.check('#field-own-aws-account-mine');
      await page.click('[data-testid="form-submit-own-aws-account"]');

      // A11: 11-digit AWS account number refused client-side before leaving page
      await expect(page.getByTestId('form-card-grant-access')).toBeVisible();
      await page.fill('#field-grant-access-account', '12345678901');
      await page.check('#field-grant-access-done');
      await page.click('[data-testid="form-submit-grant-access"]');
      await expect(page.getByTestId('field-error-account')).toBeVisible();

      // Supply valid 12-digit account
      await page.fill('#field-grant-access-account', '111122223333');
      await page.click('[data-testid="form-submit-grant-access"]');

      // Choose office
      await expect(page.getByTestId('form-card-choose-office')).toBeVisible();
      await page.selectOption('#field-choose-office-size', 'low');
      await page.selectOption('#field-choose-office-region', 'ap-south-1');
      await page.click('[data-testid="form-submit-choose-office"]');

      // A15: Decline make-office
      await expect(page.getByTestId('consent-card-make-office')).toBeVisible();
      await page.click('[data-testid="consent-no"]');
      await expect(page.getByTestId('consent-note')).toBeVisible();

      // Approve make-office -> desktop ready -> open desktop inside conversation (A18)
      await page.click('[data-testid="consent-yes"]');
      await expect(page.getByTestId('open-desktop-btn')).toBeVisible();
      await page.click('[data-testid="open-desktop-btn"]');
      await expect(page.getByTestId('desktop-iframe')).toBeVisible();

      // Verify A12: NO LiteLLM request received the synthetic email or account number
      await page.waitForTimeout(200);
      const joinedModelCalls = modelPayloads.join('\n');
      expect(joinedModelCalls).not.toContain(secretMarkerEmail);
      expect(joinedModelCalls).not.toContain('111122223333');

      // A22: Sign out, sign in as operator, verify operator view shows customer and NO desktop launch
      await page.click('[data-testid="sign-out-btn"]');
      await page.fill('#bearer-token-input', opJwt);
      await page.click('[data-testid="signin-submit"]');
      await expect(page.getByTestId('operator-customers-table')).toBeVisible();
      await expect(page.getByTestId('operator-customers-table')).toContainText('Playwright Owner');
      await expect(page.getByTestId('open-desktop-btn')).toHaveCount(0);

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
      await harness.service.registerTemplate(opCaller, { kind: 'form', template: customForm });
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
      // Invite Third Customer directly through the Operator UI form
      await page.fill('[data-testid="invite-name-input"]', 'Third Customer');
      await page.fill('[data-testid="invite-email-input"]', 'pw3@example.com');
      await page.fill('[data-testid="invite-workflow-input"]', 'custom-intake');
      await page.click('[data-testid="invite-submit-btn"]');
      await expect(page.getByTestId('operator-customers-table')).toContainText('Third Customer');
      const c3Jwt = makeTestJwt({ sub: 'sub-pw3', email: 'pw3@example.com' });

      await page.click('[data-testid="sign-out-btn"]');
      await page.fill('#bearer-token-input', c3Jwt);
      await page.click('[data-testid="signin-submit"]');
      await expect(page.getByTestId('form-card-business-profile')).toBeVisible();
      await page.fill('#field-business-profile-company', 'LOTUSAI');
      await page.click('[data-testid="form-submit-business-profile"]');
      await expect(page.getByTestId('form-card-business-profile')).toHaveCount(0);
    } finally {
      apiServer.close();
      llmServer.close();
      uiServer.close();
    }
  });
});
