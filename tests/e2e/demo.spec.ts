// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { test, expect } from '@playwright/test';
import type { Server } from 'node:http';
import { startDemo } from '../../scripts/local-demo.mjs';
let server: Server;
let url: string;
test.beforeAll(async () => {
  server = await startDemo(0);
  url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/';
});
test.afterAll(async () => {
  server?.closeAllConnections();
  server?.close();
});

test('desktop single assistant conversation shows progress, forms, thinking and chat history', async ({ page }) => {
  // This flow has its own customer so it does not change the mobile lifecycle test.
  const desktopServer = await startDemo(0);
  try {
    await page.setViewportSize({ width: 1344, height: 756 });
    await page.goto('http://127.0.0.1:' + (desktopServer.address() as { port: number }).port + '/');
    await page.getByTestId('demo-customer').click();
    await expect(page.getByRole('list', { name: 'Onboarding steps' })).toBeVisible();
    await expect(page.getByTestId('form-card-own-gmail')).toBeVisible();
    await expect(page.getByTestId('header-open-office')).toBeDisabled();
    await expect(page.getByTestId('desktop-card')).toHaveCount(0);
    await expect(page.getByTestId('view-office-report-btn')).toHaveCount(0);
    await expect(page.getByTestId('show-removal-btn')).toHaveCount(0);
    await expect(page.getByRole('region', { name: 'Assistant AI Chat' })).toBeVisible();
    await expect(page.locator('.conversation')).toHaveCount(1);
    await expect(page.getByTestId('tab-onboarding')).toHaveCount(0);
    await expect(page.getByTestId('waiting-says')).toContainText('Gmail');
    await page.getByLabel('Message Lotus').fill('How much does this cost?');
    await page.getByLabel('Send message').click();
    await expect(page.getByText('Thinking', { exact: true })).toBeVisible();
    const streaming = page.locator('[data-streaming="true"]');
    await expect(streaming).toBeVisible();
    const partial = (await streaming.textContent()) ?? '';
    expect(partial.length).toBeLessThan(120);
    await expect(streaming).toHaveCount(0);
    const history = await page.getByLabel('Conversation history').locator('[data-chat-role]').evaluateAll(nodes => nodes.map(n => ({ role:n.getAttribute('data-chat-role'), text:n.textContent })));
    const request = history.findIndex(m => m.role === 'user' && m.text?.includes('How much does this cost?'));
    expect(request).toBeGreaterThan(0);
    expect(history.slice(0,request).some(m => m.role === 'assistant' && m.text?.includes('Gmail'))).toBe(true);
    expect(history[request+1]?.role).toBe('assistant');
    expect(history[request+1]?.text).toContain('AWS bills your own account');
    await expect(page.getByText(/AWS bills your own account when/)).toBeVisible();
    await page.getByRole('button',{name:'Review or fill the form manually'}).click();
    await page.fill('#field-own-gmail-address', 'draft.demo@gmail.com');
    await expect(page.getByTestId('form-card-own-gmail')).toBeVisible();
    await expect(page.locator('#field-own-gmail-address')).toHaveValue('draft.demo@gmail.com');
    await expect(page.getByText(/AWS bills your own account when/)).toBeVisible();
    await expect(page.getByTestId('form-card-own-gmail')).toBeVisible();
    await expect(page.locator('#field-own-gmail-address')).toHaveValue('draft.demo@gmail.com');
    await expect(page.getByText(/AWS bills your own account when/)).toBeVisible();
    await page.fill('#field-own-gmail-address', 'layout.demo@gmail.com');
    await page.check('#field-own-gmail-mine');
    await page.getByTestId('form-submit-own-gmail').click();
    await expect(page.getByTestId('form-card-own-aws-account')).toBeVisible();
    await expect(page.getByTestId('historical-form-card').filter({hasText:'Their own Gmail'})).toBeVisible();
    await expect(page.getByTestId('waiting-says')).toContainText('AWS');
    await expect(page.getByTestId('form-button-own-aws-account')).toHaveAttribute('href', 'https://portal.aws.amazon.com/billing/signup');
    await page.getByLabel('Message Lotus').fill('Why my own AWS account?');
    await page.getByLabel('Send message').click();
    await expect(page.getByText(/You own the AWS account so/)).toBeVisible();
    const panels = await page.locator('.unified-layout > aside, .unified-layout > .assistant-pane').evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect().toJSON()));
    expect(panels).toHaveLength(2);
    expect(panels[0].right).toBeLessThan(panels[1].left);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  } finally {
    desktopServer.closeAllConnections();
    desktopServer.close();
  }
});

test('mobile demo shows thinking, resumes, opens the embedded preview and leaves', async ({ page }) => {
  test.setTimeout(90000); // Includes paced chat replies and simulated provisioning.
  await page.setViewportSize({ width: 390, height: 844 });
  const errors: string[] = [];
  page.on('pageerror', (err) => errors.push(err.message));
  await page.goto(url);
  const byId = (id: string) => page.getByTestId(id);
  await byId('demo-customer').click();
  await expect(byId('say-step-welcome')).toContainText('one step at a time');
  await expect(byId('waiting-says')).toContainText('Gmail');
  await expect(byId('form-card-own-gmail')).toBeVisible();
  await page.getByLabel('Message Lotus').fill('How much does this cost?');
  await page.getByLabel('Send message').click();
  await expect(page.getByText('Thinking', { exact: true })).toBeVisible();
  await expect(page.locator('.dots i')).toHaveCount(3);
  await expect(page.getByText(/AWS bills your own/)).toBeVisible();
  await page.getByRole('button',{name:'Yes, I have one',exact:true}).click();
  await expect(byId('current-question')).toContainText('Gmail address');
  await page.getByLabel('Message Lotus').fill('Which email should I give?');
  await page.getByLabel('Send message').click();
  await expect(page.getByText(/Use an address ending in @gmail.com/)).toBeVisible();
  await page.getByLabel('Message Lotus').fill('My email is owner.demo@gmail.com');
  await page.getByLabel('Send message').click();
  await expect(byId('current-question')).toContainText('only one who knows');
  await page.getByRole('button',{name:'Yes',exact:true}).click();
  await expect(byId('current-question')).toContainText('Review your answers');
  await byId('form-submit-own-gmail').click();
  await expect(byId('form-card-own-aws-account')).toBeVisible();
  await page.reload();
  await expect(byId('form-card-own-aws-account')).toBeVisible();
  await page.getByLabel('Message Lotus').fill('not yet');
  await page.getByLabel('Send message').click();
  await expect(page.getByText(/We will wait until you can confirm/)).toBeVisible();
  await page.getByRole('button',{name:'Yes',exact:true}).click();
  await expect(byId('current-question')).toContainText('own AWS account');
  await page.getByLabel('Message Lotus').fill('yes');
  await page.getByLabel('Send message').click();
  await expect(byId('current-question')).toContainText('Review your answers');
  await byId('form-submit-own-aws-account').click();
  const awsPreviewLink = byId('form-button-grant-access');
  await expect(awsPreviewLink).toHaveAttribute('href', 'https://console.aws.amazon.com/cloudformation/home#/stacks');
  await expect(awsPreviewLink).toHaveAttribute('target', '_blank');
  await expect(byId('demo-aws-preview-note')).toContainText('no AWS permissions are granted');
  await page.getByLabel('Message Lotus').fill('12345678901');
  await page.getByLabel('Send message').click();
  await expect(page.getByText(/does not match the required format/)).toBeVisible();
  await page.getByLabel('Message Lotus').fill('111122223333');
  await page.getByLabel('Send message').click();
  await expect(byId('current-question')).toContainText('CREATE_COMPLETE');
  await page.getByRole('button',{name:'Yes',exact:true}).click();
  await byId('form-submit-grant-access').click();
  await page.getByLabel('Message Lotus').fill('I want four processors and 16 GB');
  await page.getByLabel('Send message').click();
  await expect(byId('current-question')).toContainText('Where should your computer run');
  await page.getByRole('button',{name:'Help me choose',exact:true}).click();
  await expect(byId('current-question')).toContainText('Where is your business located');
  await page.getByLabel('Message Lotus').fill('I live in India, Dehradun');
  await page.getByLabel('Send message').click();
  await expect(byId('current-question')).toContainText('Would you like Mumbai');
  await page.getByRole('button',{name:'Yes, choose this',exact:true}).click();
  await expect(byId('current-question')).toContainText('Review your answers');
  await expect(page.locator('#field-choose-office-size')).toHaveValue('medium');
  await expect(page.locator('#field-choose-office-region')).toHaveValue('ap-south-1');
  await page.getByLabel('Message Lotus').fill('change region to Ireland');
  await page.getByLabel('Send message').click();
  await expect(page.locator('#field-choose-office-region')).toHaveValue('eu-west-1');
  await byId('form-submit-choose-office').click();
  await byId('consent-no').click();
  await expect(byId('consent-note')).toBeVisible();
  await byId('consent-yes').click();
  await expect(byId('header-open-office')).toBeEnabled({timeout:30000});
  await expect(page.getByText(/Your office is ready. Select the blue Open my office/)).toBeVisible();
  await expect(byId('desktop-iframe')).toHaveCount(0);
  await expect(byId('view-office-report-btn')).toHaveCount(0);
  await expect(byId('show-removal-btn')).toHaveCount(0);
  await byId('header-open-office').click();
  await expect(byId('desktop-iframe')).toBeVisible();
  await expect(byId('view-office-report-btn')).toBeVisible();
  await expect(byId('show-removal-btn')).toBeVisible();
  await expect(page.frameLocator('iframe').getByText(/local preview/)).toBeVisible();
  // The office entry remains reachable even after chat history grows. Hiding
  // and reopening the frame must not replace the desktop launch token.
  const originalDesktop=await byId('desktop-iframe').getAttribute('src');
  await byId('hide-desktop-btn').click();
  await expect(byId('desktop-iframe')).toBeHidden();
  await expect(byId('desktop-card')).toBeHidden();
  await expect(byId('view-office-report-btn')).toHaveCount(0);
  await expect(byId('show-removal-btn')).toHaveCount(0);
  await expect(page.getByRole('button',{name:'Show desktop',exact:true})).toHaveCount(0);
  await byId('header-open-office').click();
  await expect(byId('desktop-iframe')).toBeInViewport({ratio:.3});
  expect(await byId('desktop-iframe').getAttribute('src')).toBe(originalDesktop);
  await byId('view-office-report-btn').click();
  await expect(byId('office-report-card')).toHaveCount(1);
  await page.getByLabel('Message Lotus').fill('How do backups work?');
  await page.getByLabel('Send message').click();
  await expect(page.getByText(/Your office uses nightly backups/)).toBeVisible();
  await expect(page.locator('[data-streaming="true"]')).toHaveCount(0);
  await expect(page.getByText(/Your office uses nightly backups/)).toBeInViewport({ratio:.8});
  const chronology=await page.getByLabel('Conversation history').locator('[data-chat-role]:not([hidden])').evaluateAll(rows=>rows.map(row=>({role:row.getAttribute('data-chat-role'),text:row.textContent,report:!!row.querySelector('[data-testid="office-report-card"]')})));
  const reportIndex=chronology.findIndex(row=>row.report);
  const backupIndex=chronology.findIndex(row=>row.role==='user'&&row.text?.includes('How do backups work?'));
  expect(reportIndex).toBeGreaterThanOrEqual(0);
  expect(backupIndex).toBeGreaterThan(reportIndex);
  expect(chronology.at(-1)?.text).toContain('Your office uses nightly backups');
  await byId('header-open-office').click();
  await expect(byId('desktop-iframe')).toBeInViewport({ratio:.3});
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  await byId('sign-out-btn').click();
  await byId('demo-operator').click();
  await expect(byId('header-open-office')).toHaveCount(0);
  await page.getByLabel('Message Lotus').fill('Show all customers');
  await page.getByLabel('Send message').click();
  await expect(byId('operator-customers-table')).toContainText('ready');
  await expect(byId('desktop-iframe')).toHaveCount(0);
  await page.getByRole('button', { name: 'Check', exact: true }).click();
  await expect(byId('operator-confirm-card')).toBeVisible();
  await expect(byId('operator-output')).toHaveCount(0);
  await byId('operator-confirm-btn').click();
  await expect(byId('operator-output')).toContainText('disk_used_percent');
  await byId('sign-out-btn').click();
  await byId('demo-customer').click();
  await expect(byId('show-removal-btn')).toHaveCount(0);
  await byId('header-open-office').click();
  await byId('show-removal-btn').click();
  await byId('removal-arm-btn').click();
  await byId('removal-confirm-btn').click();
  await expect(byId('removal-recheck-btn')).toBeVisible();
  await expect(byId('removal-aws-link')).toHaveCount(0);
  await expect(async () => {
    if (await byId('removal-recheck-btn').isVisible()) await byId('removal-recheck-btn').click({ timeout: 2000 });
    await expect(page.getByRole('heading', {name:'Your office has been removed',exact:true})).toBeVisible({ timeout: 500 });
  }).toPass({ timeout: 8000 });
  await expect(byId('desktop-iframe')).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('hosted sign-in uses the exact configured domain and a fresh PKCE state', async ({ page }) => {
  await page.route('**/orch-config.json', (route) =>
    route.fulfill({
      json: {
        endpointUrl: url,
        cognitoDomain: 'signin.example.test',
        cognitoAppClientId: 'public-client',
        litellmEndpoint: '',
      },
    }),
  );
  await page.route('https://signin.example.test/**', (r) => r.fulfill({ body: 'Cognito redirect test' }));
  await page.goto(url);
  await expect(page.locator('#bearer-token-input')).toHaveCount(0);
  await page.getByRole('button', { name: /Sign in with Cognito/ }).click();
  await page.waitForURL('https://signin.example.test/**');
  const params = new URL(page.url()).searchParams;
  expect(params.get('code_challenge_method')).toBe('S256');
  expect(params.get('code_challenge')).toHaveLength(43);
  expect(params.get('state')).toHaveLength(43);
  expect(params.get('redirect_uri')).toBe(url);
  expect(params.get('response_type')).toBe('code');
  await page.goto(url + '?code=test&state=wrong');
  await expect(page.getByText(/Sign-in expired/)).toBeVisible();
});

// A nontechnical operator can supply one detail per turn and confirm in chat.
test('operator collects invitation details in chat and confirms once', async ({ page }) => {
  const operatorServer = await startDemo(0);
  try {
    await page.goto('http://127.0.0.1:' + (operatorServer.address() as {port:number}).port + '/');
    await page.getByTestId('demo-operator').click();
    const composer=page.getByLabel('Message Lotus');
    const send=page.getByLabel('Send message');
    async function ask(message:string) {await composer.fill(message);await send.click();}
    await page.getByTestId('header-invite-customer').click();
    await expect(page.getByTestId('operator-invite-form')).toBeVisible();
    await expect(page.getByText("What is the customer's name?",{exact:true})).toBeVisible();
    await expect(page.getByTestId('invite-name-input')).toHaveCount(0);
    await ask('Demo Customer');
    await expect(page.getByText("What is the customer's email address?",{exact:true})).toBeVisible();
    await ask('demo.new@example.test');
    await expect(page.getByTestId('invite-name-input')).toHaveValue('Demo Customer');
    await expect(page.getByTestId('invite-email-input')).toHaveValue('demo.new@example.test');
    await expect(page.getByTestId('invite-workflow-input')).toHaveValue('cloud-office');
    await expect(page.getByTestId('invite-submit-btn')).toBeEnabled();
    await ask('Send invite');
    await expect(page.getByRole('heading',{name:'Invitation created',exact:true})).toBeVisible();
    await expect(page.getByText('Demo invitation created. No email was sent.')).toBeVisible();
    await ask('Show all customers');
    await expect(page.getByTestId('operator-customers-table').getByText('Demo Customer',{exact:true})).toBeVisible();
    await expect(page.getByRole('heading',{name:'Invitation created',exact:true})).toBeVisible();
  } finally {operatorServer.closeAllConnections();operatorServer.close();}
});
