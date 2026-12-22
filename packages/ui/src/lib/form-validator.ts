// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

export interface UiFormButton {
  label: string;
  opens: 'address' | 'access-grant';
  address: string | null;
}

export interface UiFormField {
  id: string;
  label: string;
  kind: 'text' | 'email' | 'digits' | 'choice' | 'yes';
  required: boolean;
  help: string | null;
  pattern: string | null;
  choices: Array<{ id: string; label: string }> | null;
}

export interface UiFormTemplate {
  schema_version: '1.0.0';
  id: string;
  title: string;
  intro: string;
  button: UiFormButton | null;
  fields: UiFormField[];
  send_label: string;
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DIGITS_RE = /^[0-9]+$/;

export function validateUiField(
  field: UiFormField,
  value: string | boolean | undefined,
): string | null {
  if (field.kind === 'yes') {
    if (!field.required && value === undefined) return null;
    if (typeof value !== 'boolean') {
      return `${field.label} must be checked or unchecked.`;
    }
    if (field.required && !value) {
      return `${field.label} must be ticked to continue.`;
    }
    return null;
  }

  const str = typeof value === 'string' ? value.trim() : '';
  if (field.required && str.length === 0) {
    return `${field.label} is required.`;
  }
  if (!field.required && str.length === 0) {
    return null;
  }
  if (str.length > 254) {
    return `${field.label} must be at most 254 characters.`;
  }
  if (field.kind === 'email' && !EMAIL_RE.test(str)) {
    return `${field.label} must be a valid email address.`;
  }
  if (field.kind === 'digits' && !DIGITS_RE.test(str)) {
    return `${field.label} must contain digits only.`;
  }
  if (field.kind === 'choice') {
    const allowed = new Set((field.choices ?? []).map((c) => c.id));
    if (!allowed.has(str)) {
      return `Please choose a valid option for ${field.label}.`;
    }
  }
  if (field.pattern) {
    const re = new RegExp(`^(?:${field.pattern})$`);
    if (!re.test(str)) {
      return `${field.label} does not match the required format.`;
    }
  }
  return null;
}

export function validateUiForm(
  form: UiFormTemplate,
  values: Record<string, string | boolean>,
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of form.fields) {
    const err = validateUiField(field, values[field.id]);
    if (err) {
      errors[field.id] = err;
    }
  }
  return errors;
}
