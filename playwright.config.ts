// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './tests/e2e',
  timeout: 45000,
  retries: 0,
  use: {
    headless: true,
    channel: 'chrome',
    viewport: { width: 1280, height: 800 },
  },
});
