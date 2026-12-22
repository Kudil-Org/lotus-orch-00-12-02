// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { execFileSync } from 'node:child_process';

import { resolve } from 'node:path';

/**
 * Automated pre-flight check for live SOW acceptance (P01-P09 & A01-A36).
 * Fails immediately if required cloud/environment inputs are absent.
 */
const root = resolve(import.meta.dirname, '..');
try {
  process.loadEnvFile(resolve(root, '.env'));
} catch (error) {
  if (error.code !== 'ENOENT') throw error;
}
const requiredEnv = [
  'ORCH_AWS_ACCOUNT_ID',
  'ORCH_COGNITO_USER_POOL_ID',
  'ORCH_COGNITO_APP_CLIENT_ID',
  'ORCH_LITELLM_ENDPOINT',
  'ORCH_ROUTE53_DOMAIN',
  'ORCH_OPERATOR_TOKEN',
  'ORCH_CUSTOMER1_AWS_ACCOUNT',
  'ORCH_CUSTOMER2_AWS_ACCOUNT',
];

const missing = requiredEnv.filter((k) => !process.env[k]?.trim());
if (missing.length > 0) {
  console.error(`BLOCKED: Missing live acceptance inputs: ${missing.join(', ')}`);
  process.exit(1);
}

const accounts = ['ORCH_AWS_ACCOUNT_ID', 'ORCH_CUSTOMER1_AWS_ACCOUNT', 'ORCH_CUSTOMER2_AWS_ACCOUNT'].map(
  (k) => process.env[k].trim(),
);
if (accounts.some((v) => !/^\d{12}$/.test(v)) || new Set(accounts).size !== 3) {
  console.error('BLOCKED: Three distinct AWS accounts are required for live acceptance.');
  process.exit(1);
}
console.log('Running P01 schema & file validation...');
execFileSync('node', [resolve(root, 'scripts/verify-p01.mjs')], { stdio: 'inherit' });

if (!process.argv.includes('--deploy')) {
  console.log('Local preflight passed. Cloud connectivity, identities and permissions remain unverified.');
  process.exit(0);
}
console.log('Running bring-up against provider AWS account...');
execFileSync(
  'node',
  [
    resolve(root, 'node_modules/typescript/bin/tsc'),
    '-b',
    'packages/shared',
    'packages/service',
    'packages/cli',
  ],
  {
    cwd: root,
    stdio: 'inherit',
  },
);
execFileSync('node', [resolve(root, 'packages/cli/dist/index.js'), 'bring-up'], {
  cwd: root,
  stdio: 'inherit',
});

console.log(
  'Live bring-up complete. Proceed with Playwright & manual AWS A01-A36 verification per GUIDE.md.',
);
