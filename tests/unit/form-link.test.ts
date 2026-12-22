// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { describe, expect, it } from 'vitest';
import { resolveFormButtonHref, DEMO_AWS_CONSOLE } from '../../packages/ui/src/lib/form-link';
import type { UiFormButton } from '../../packages/ui/src/lib/form-validator';

describe('onboarding external links', () => {
  const grant: UiFormButton = { label: 'Open AWS to let us in', opens: 'access-grant', address: null };
  const quickCreate = 'https://ap-south-1.console.aws.amazon.com/cloudformation/home?region=ap-south-1#/stacks/create/review?templateURL=https%3A%2F%2Fexample.invalid%2Ftemplate.yaml&param_TrustedAccount=999988887777&param_ExternalId=synthetic';

  it('opens the real console in demo mode without fake template, account or role parameters', () => {
    expect(resolveFormButtonHref(grant, quickCreate, true)).toBe(DEMO_AWS_CONSOLE);
    expect(DEMO_AWS_CONSOLE).not.toMatch(/templateURL|param_|create\/review|quickcreate/);
    expect(new URL(DEMO_AWS_CONSOLE).hostname).toBe('console.aws.amazon.com');
  });

  it('preserves the exact prefilled quick-create URL in production', () => {
    expect(resolveFormButtonHref(grant, quickCreate, false)).toBe(quickCreate);
    expect(resolveFormButtonHref(grant, null, false)).toBeNull();
  });

  it('opens official sign-up pages in both modes and does not create a link for absent buttons', () => {
    for (const address of ['https://accounts.google.com/signup', 'https://portal.aws.amazon.com/billing/signup']) {
      const button: UiFormButton = { label: 'Open sign-up page', opens: 'address', address };
      expect(resolveFormButtonHref(button, null, true)).toBe(address);
      expect(resolveFormButtonHref(button, null, false)).toBe(address);
    }
    expect(resolveFormButtonHref(null, quickCreate, true)).toBeNull();
  });
});
