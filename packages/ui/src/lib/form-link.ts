// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import type { UiFormButton } from './form-validator';

// In the local demo, the service returns synthetic account/role/template data.
// Never send that data to the real CloudFormation quick-create page.
export const DEMO_AWS_CONSOLE = 'https://console.aws.amazon.com/cloudformation/home#/stacks';

export function resolveFormButtonHref(
  button: UiFormButton | null,
  accessGrantAddress: string | null,
  demo: boolean,
): string | null {
  if (!button) return null;
  if (button.opens === 'access-grant') {
    return demo ? DEMO_AWS_CONSOLE : accessGrantAddress;
  }
  return button.address;
}
