// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
// Browser-safe secret checks, shared with backend validation.
const SECRET_VALUE_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: 'AWS access key', regex: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/ },
  { name: 'private key block', regex: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  {
    name: 'bearer or JWT token',
    regex: /\bBearer\s+[A-Za-z0-9._~+/-]{16,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}/,
  },
  {
    name: 'provider token prefix',
    regex:
      /\b(?:ghp_[A-Za-z0-9]{20,}|gho_[A-Za-z0-9]{20,}|sk-[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\b/,
  },
  {
    name: 'JWT credential',
    regex: /\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/,
  },
  {
    name: 'embedded secret assignment',
    regex:
      /\b(?:aws_secret_access_key|api_key|apikey|secret_key|auth_token|password|passwd)\s*[:=]\s*['"]?[A-Za-z0-9/+=._-]{6,}['"]?/i,
  },
];

function collectStrings(value: unknown, out: string[]): void {
  if (typeof value === 'string') {
    out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectStrings(item, out);
    }
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const v of Object.values(value)) {
      collectStrings(v, out);
    }
  }
}

export function detectEmbeddedSecret(template: unknown): string | null {
  const strings: string[] = [];
  collectStrings(template, strings);
  for (const s of strings) {
    for (const rule of SECRET_VALUE_PATTERNS) {
      if (rule.regex.test(s)) {
        return rule.name;
      }
    }
  }
  return null;
}

