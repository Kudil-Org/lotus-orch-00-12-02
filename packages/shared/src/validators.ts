// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { detectEmbeddedSecret } from './secret-scan.js';
export { detectEmbeddedSecret } from './secret-scan.js';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import Ajv2020Module from 'ajv/dist/2020.js';
import type { Ajv2020 as Ajv2020Type } from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import type { ValidateFunction } from 'ajv';
import type {
  AnyTemplate,
  FormFieldDefinition,
  FormTemplate,
  OfficeReport,
  OrchEvent,
  ProblemType,
  ScriptTemplate,
  TemplateKind,
  WorkflowTemplate,
} from './types.js';

type Ajv2020Ctor = new (opts?: ConstructorParameters<typeof Ajv2020Type>[0]) => Ajv2020Type;
const Ajv2020 = ((Ajv2020Module as unknown as { default?: Ajv2020Ctor }).default ??
  Ajv2020Module) as unknown as Ajv2020Ctor;
const addFormats =
  (addFormatsModule as unknown as { default?: typeof addFormatsModule }).default ?? addFormatsModule;

export interface TemplateLookup {
  hasTemplate(kind: 'form' | 'script', id: string): Promise<ScriptTemplate | FormTemplate | null>;
}

export class OrchProblemError extends Error {
  public readonly type: ProblemType;
  public readonly status: number;
  public readonly detail?: string;

  constructor(type: ProblemType, status: number, title: string, detail?: string) {
    super(title);
    this.name = 'OrchProblemError';
    this.type = type;
    this.status = status;
    if (detail !== undefined) {
      this.detail = detail;
    }
  }
}

export class SchemaRegistry {
  private readonly ajv: InstanceType<typeof Ajv2020>;
  private readonly validateWorkflowSchema: ValidateFunction;
  private readonly validateFormSchema: ValidateFunction;
  private readonly validateScriptSchema: ValidateFunction;
  private readonly validateReportSchema: ValidateFunction;
  private readonly validateEventSchema: ValidateFunction;

  constructor(sowDir: string) {
    this.ajv = new Ajv2020({ allErrors: true, strict: true, strictRequired: true, allowUnionTypes: true });
    (addFormats as unknown as (instance: unknown) => void)(this.ajv);

    const load = (name: string): Record<string, unknown> =>
      JSON.parse(readFileSync(resolve(sowDir, name), 'utf8')) as Record<string, unknown>;

    this.validateWorkflowSchema = this.ajv.compile(load('workflow-template.schema.json'));
    this.validateFormSchema = this.ajv.compile(load('form-template.schema.json'));
    this.validateScriptSchema = this.ajv.compile(load('script-template.schema.json'));
    this.validateReportSchema = this.ajv.compile(load('office-report.schema.json'));
    this.validateEventSchema = this.ajv.compile(load('event.schema.json'));
  }

  public validateTemplateSchema(
    kind: TemplateKind,
    template: unknown,
  ): { valid: boolean; message: string } {
    const fn =
      kind === 'workflow'
        ? this.validateWorkflowSchema
        : kind === 'form'
          ? this.validateFormSchema
          : this.validateScriptSchema;
    const valid = Boolean(fn(template));
    if (valid) {
      return { valid: true, message: 'ok' };
    }
    const first = fn.errors?.[0];
    const message = first
      ? `${first.instancePath || '/'} ${first.message ?? 'failed schema validation'}`.trim()
      : 'Template failed JSON Schema validation.';
    return { valid: false, message };
  }

  public validateReport(report: unknown): report is OfficeReport {
    return Boolean(this.validateReportSchema(report));
  }

  public getReportErrors(): string {
    return (this.validateReportSchema.errors ?? [])
      .map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`.trim())
      .join('; ');
  }

  public validateEvent(event: unknown): event is OrchEvent {
    return Boolean(this.validateEventSchema(event));
  }

  public getEventErrors(): string {
    return (this.validateEventSchema.errors ?? [])
      .map((e) => `${e.instancePath || '/'} ${e.message ?? ''}`.trim())
      .join('; ');
  }
}

const SECRET_ASK_REGEX =
  /\b(?:password|passcode|passphrase|secret[\s_-]?key|access[\s_-]?key|api[\s_-]?key|private[\s_-]?key|security[\s_-]?key|token|otp|(?:mfa|2fa)[\s_-]?code|(?:seed|recovery|backup)[\s_-]?(?:phrase|code)|verification[\s_-]?code|authentication[\s_-]?code|security[\s_-]?code|pin|cvv|cvc|card[\s_-]?number|credit[\s_-]?card|debit[\s_-]?card)\b/i;

export function detectSecretAskedInForm(form: FormTemplate): string | null {
  const prompts = [
    form.title,
    form.intro,
    form.send_label,
    form.button?.label,
    ...form.fields.flatMap((f) => [f.help, f.label, ...(f.choices ?? []).map((c) => c.label)]),
  ];
  for (const part of prompts) {
    if (!part) continue;
    // Strip only a direct prohibition, never a whole sentence containing one.
    const prohibition = new RegExp(String.raw`\b(?:never|do not|don't|won't|will not)\s+(?:ask|request|collect|enter|type|provide|share|submit|paste|send|give|input)(?:\s+(?:for|your|its|the|a|an|any|to|us|me|our|you|AWS))*\s+` + SECRET_ASK_REGEX.source, 'gi');
    const requests = part.replace(prohibition, '').split(/[.!?;\n]|,|\b(?:but|however|instead|then|and)\b/i);
    if (
      requests.some(
        (line) =>
          SECRET_ASK_REGEX.test(line) &&
          /(?:enter|type|provide|share|submit|paste|send|give|input|your)\b/i.test(line),
      )
    )
      return 'This form asks for a forbidden secret or payment detail.';
  }
  for (const field of form.fields) {
    if (SECRET_ASK_REGEX.test(field.id.replace(/_/g,' '))) {
      return `Field "${field.id}" appears to ask for a forbidden secret or payment detail.`;
    }
    if (field.kind !== 'yes') {
      const labelClean = field.label.replace(
        /\bnever\s+(?:ask|asks|asking|collect|request)\b[^.?!]*/gi,
        '',
      );
      if (SECRET_ASK_REGEX.test(labelClean)) {
        return `Field "${field.id}" appears to ask for a forbidden secret or payment detail.`;
      }
    }
  }
  return null;
}

/** Identify the field contract, not a particular supplier template identifier. */
export function isAccessGrantForm(form: FormTemplate): boolean {
  return form.button?.opens === 'access-grant' &&
    form.fields.some(f => f.id === 'account' && f.kind === 'digits' && f.required) &&
    form.fields.some(f => f.kind === 'yes' && f.required);
}

export function isOfficeChoiceForm(form: FormTemplate): boolean {
  const valid = (id: string, choices: string[]) => form.fields.some(f =>
    f.id === id && f.kind === 'choice' && f.required && f.choices?.length === choices.length &&
    choices.every(c => f.choices!.some(x => x.id === c)));
  return valid('size', ['low', 'medium', 'high']) && valid('region', ['ap-south-1', 'us-east-1', 'eu-west-1']);
}

export function validateScriptSemantics(script: ScriptTemplate): string | null {
  const matches = script.commands.matchAll(/\{\{([a-zA-Z0-9_]+)\}\}/g);
  const declared = new Set(script.uses);
  for (const m of matches) {
    const name = m[1];
    if (name && !declared.has(name as ScriptTemplate['uses'][number])) {
      return `Script uses placeholder "{{${name}}}" not declared in "uses".`;
    }
  }
  if (!script.reports.includes('status')) {
    return 'Script reports must include "status".';
  }
  return null;
}

export function validateFormSemantics(form: FormTemplate): string | null {
  const seenFields = new Set<string>();
  for (const field of form.fields) {
    if (seenFields.has(field.id)) {
      return `Duplicate field id "${field.id}" in form.`;
    }
    seenFields.add(field.id);
    if (field.pattern !== null) {
      if (field.pattern.length>128 || /\\[1-9]|\(\?[=!<]|\([^)]*[+*{][^)]*\)[+*{]/.test(field.pattern))
        return `Unsafe regular expression in field "${field.id}".`;
      try {
        new RegExp(`^(?:${field.pattern})$`);
      } catch {
        return `Invalid regular expression in field "${field.id}".`;
      }
    }
    if (field.choices !== null) {
      const seenChoices = new Set<string>();
      for (const c of field.choices) {
        if (seenChoices.has(c.id)) {
          return `Duplicate choice id "${c.id}" in field "${field.id}".`;
        }
        seenChoices.add(c.id);
      }
    }
  }
  return null;
}

export async function validateTemplateForRegistration(
  registry: SchemaRegistry,
  kind: TemplateKind,
  rawTemplate: unknown,
  lookup: TemplateLookup,
): Promise<AnyTemplate> {
  const schemaCheck = registry.validateTemplateSchema(kind, rawTemplate);
  if (!schemaCheck.valid) {
    throw new OrchProblemError(
      'file-fails-schema',
      422,
      'The Template failed its schema check.',
      schemaCheck.message,
    );
  }

  const secret = detectEmbeddedSecret(rawTemplate);
  if (secret !== null) {
    throw new OrchProblemError(
      'secret-found',
      422,
      'A Template may not contain a key, password or token.',
      `Detected ${secret}.`,
    );
  }

  if (kind === 'form') {
    const form = rawTemplate as FormTemplate;
    const formErr = validateFormSemantics(form);
    if (formErr !== null) {
      throw new OrchProblemError('file-fails-schema', 422, formErr);
    }
    const secretAsked = detectSecretAskedInForm(form);
    if (secretAsked !== null) {
      throw new OrchProblemError(
        'secret-asked',
        422,
        'A Form Template may not ask for a password, key, token, code or card number.',
        secretAsked,
      );
    }
    return form;
  }

  if (kind === 'script') {
    const script = rawTemplate as ScriptTemplate;
    const scriptErr = validateScriptSemantics(script);
    if (scriptErr !== null) {
      throw new OrchProblemError('file-fails-schema', 422, scriptErr);
    }
    return script;
  }

  const workflow = rawTemplate as WorkflowTemplate;
  const seenSteps = new Set<string>();
  let provisionCount = 0;
  let sawFormStep = false;
  let sawGrant = false;
  let sawChoice = false;
  let sawAccess = false;

  for (const step of workflow.steps) {
    if (seenSteps.has(step.id)) {
      throw new OrchProblemError('file-fails-schema', 422, `Duplicate step id "${step.id}" in workflow.`);
    }
    seenSteps.add(step.id);

    if (step.if_it_fails === 'ask-again' && !sawFormStep) {
      throw new OrchProblemError(
        'file-fails-schema',
        422,
        `Step "${step.id}" uses ask-again without an earlier form step.`,
      );
    }

    if (step.kind === 'form') {
      if (!step.form) {
        throw new OrchProblemError('file-fails-schema', 422, `Form step "${step.id}" must name a form.`);
      }
      const foundForm = await lookup.hasTemplate('form', step.form);
      if (!foundForm) {
        throw new OrchProblemError(
          'template-not-found',
          422,
          `Referenced Form Template "${step.form}" is not registered.`,
        );
      }
      sawFormStep = true;
      if (isAccessGrantForm(foundForm as FormTemplate)) sawGrant = true;
      if (isOfficeChoiceForm(foundForm as FormTemplate)) sawChoice = true;
    }

    if (step.kind === 'access-check') {
      if (!sawGrant) throw new OrchProblemError('file-fails-schema', 422, 'Access check requires an earlier grant-access form.');
      sawAccess = true;
    }
    if ((step.kind === 'script' || step.kind === 'desktop') && provisionCount === 0)
      throw new OrchProblemError('file-fails-schema', 422, 'Machine scripts and desktop require an earlier provision step.');
    if (step.kind === 'provision' && (!sawGrant || !sawChoice || !sawAccess || !step.needs_yes))
      throw new OrchProblemError('file-fails-schema', 422, 'Provision requires verified access, office choices and explicit approval.');
    if (step.kind === 'provision' || step.kind === 'script') {
      if (!step.script) {
        throw new OrchProblemError('file-fails-schema', 422, `Step "${step.id}" must name a script.`);
      }
      const foundScript = (await lookup.hasTemplate('script', step.script)) as ScriptTemplate | null;
      if (!foundScript) {
        throw new OrchProblemError(
          'template-not-found',
          422,
          `Referenced Script Template "${step.script}" is not registered.`,
        );
      }
      if (step.kind === 'provision') {
        provisionCount += 1;
        if (provisionCount > 1) {
          throw new OrchProblemError(
            'file-fails-schema',
            422,
            'A Workflow Template may have at most one provision step.',
          );
        }
        if (foundScript.runs !== 'first') {
          throw new OrchProblemError(
            'file-fails-schema',
            422,
            `Provision step "${step.id}" must reference a script with runs="first".`,
          );
        }
      } else if (foundScript.runs !== 'on-request') {
        throw new OrchProblemError(
          'file-fails-schema',
          422,
          `Script step "${step.id}" must reference a script with runs="on-request".`,
        );
      }
    }
  }

  return workflow;
}

const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const DIGITS_REGEX = /^[0-9]+$/;

export function validateSingleFieldAnswer(
  field: FormFieldDefinition,
  value: string | boolean | undefined,
): string | null {
  if (field.kind === 'yes') {
    if (!field.required && value === undefined) return null;
    if (typeof value !== 'boolean') {
      return `"${field.label}" must be a yes/no confirmation.`;
    }
    if (field.required && !value) {
      return `"${field.label}" must be checked.`;
    }
    return null;
  }

  if (typeof value !== 'string') {
    if (!field.required && value === undefined) {
      return null;
    }
    return `"${field.label}" must be text.`;
  }

  const trimmed = value.trim();
  if (detectEmbeddedSecret(trimmed)) return 'Do not include credentials or secrets in a form.';
  if (field.required && trimmed.length === 0) {
    return `"${field.label}" is required.`;
  }
  if (!field.required && trimmed.length === 0) {
    return null;
  }
  if (trimmed.length > 254) {
    return `"${field.label}" must be at most 254 characters.`;
  }

  if (field.kind === 'email' && !EMAIL_REGEX.test(trimmed)) {
    return `"${field.label}" must be a valid email address.`;
  }

  if (field.kind === 'digits' && !DIGITS_REGEX.test(trimmed)) {
    return `"${field.label}" must contain digits only.`;
  }

  if (field.kind === 'choice') {
    const validIds = new Set((field.choices ?? []).map((c) => c.id));
    if (!validIds.has(trimmed)) {
      return `"${field.label}" must be one of the offered choices.`;
    }
  }

  if (field.pattern !== null) {
    const re = new RegExp(`^(?:${field.pattern})$`);
    if (!re.test(trimmed)) {
      return `"${field.label}" does not match the required format.`;
    }
  }

  return null;
}

export function validateFormAnswers(
  form: FormTemplate,
  answers: Record<string, string | boolean> | null,
): { valid: true } | { valid: false; reason: string } {
  if (answers === null || typeof answers !== 'object' || Array.isArray(answers)) {
    return { valid: false, reason: 'Form answers must be provided as an object.' };
  }

  const allowedIds = new Set(form.fields.map((f) => f.id));
  for (const key of Object.keys(answers)) {
    if (!allowedIds.has(key)) {
      return { valid: false, reason: `Unknown field "${key}" in form submission.` };
    }
  }

  for (const field of form.fields) {
    const err = validateSingleFieldAnswer(field, answers[field.id]);
    if (err !== null) {
      return { valid: false, reason: err };
    }
  }

  return { valid: true };
}
