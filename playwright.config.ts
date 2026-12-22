// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45000,
  retries: 0,
  use: {
    headless: true,
    channel: 'chrome',
    // This suite uses only loopback fixtures and intercepted sign-in URLs.
    // Prevent Chromium background services from resolving external hosts.
    launchOptions: {
      args: ['--disable-background-networking', '--disable-component-update',
        '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1'],
    },
    viewport: { width: 1280, height: 800 },
  },
});
