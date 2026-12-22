// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { readFileSync, readdirSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import Ajv2020Module from 'ajv/dist/2020.js';
import addFormatsModule from 'ajv-formats';
import * as yaml from 'js-yaml';

const Ajv2020 = Ajv2020Module.default ?? Ajv2020Module;
const addFormats = addFormatsModule.default ?? addFormatsModule;

const sowDir = resolve(process.cwd(), 'sow');
const ajv = new Ajv2020({ allErrors: true, strict: true, allowUnionTypes: true });
addFormats(ajv);

const loadJson = (name) => JSON.parse(readFileSync(resolve(sowDir, name), 'utf8'));

const pairs = [
  ['workflow-template.schema.json', ['cloud-office.workflow-template.json']],
  [
    'form-template.schema.json',
    [
      'own-gmail.form-template.json',
      'own-aws-account.form-template.json',
      'grant-access.form-template.json',
      'choose-office.form-template.json',
    ],
  ],
  [
    'script-template.schema.json',
    [
      'install-office.script-template.json',
      'check-office.script-template.json',
      'update-office.script-template.json',
    ],
  ],
  ['office-report.schema.json', ['office-report.example.json']],
];

for (const [schemaFile, instances] of pairs) {
  const validate = ajv.compile(loadJson(schemaFile));
  for (const inst of instances) {
    const ok = validate(loadJson(inst));
    if (!ok) {
      console.error(`FAIL ${inst}:`, validate.errors);
      process.exit(1);
    }
    console.log(`PASS ${inst} -> ${schemaFile}`);
  }
}

const eventSchema = loadJson('event.schema.json');
const validateEvent = ajv.compile(eventSchema);
for (const ex of eventSchema.examples ?? []) {
  if (!validateEvent(ex)) {
    console.error('FAIL event.schema.json example:', validateEvent.errors);
    process.exit(1);
  }
}
console.log('PASS event.schema.json');

const openApi = yaml.load(readFileSync(resolve(sowDir, 'orch.openapi.yaml'), 'utf8'));
const compose = yaml.load(readFileSync(resolve(sowDir, 'orch.compose.yaml'), 'utf8'));
console.log(
  `PASS orch.openapi.yaml (openapi=${openApi.openapi}, paths=${Object.keys(openApi.paths).length})`,
);
console.log(`PASS orch.compose.yaml (services=${Object.keys(compose.services).length})`);

const files = [
  'NOTICE.txt',
  'check-office.script-template.json',
  'choose-office.form-template.json',
  'cloud-office.cloudformation.yaml',
  'cloud-office.workflow-template.json',
  'customer-access.cloudformation.yaml',
  'event.schema.json',
  'events.clickhouse.sql',
  'form-template.schema.json',
  'grant-access.form-template.json',
  'install-office.script-template.json',
  'office-report.example.json',
  'office-report.schema.json',
  'orch.compose.yaml',
  'orch.openapi.yaml',
  'own-aws-account.form-template.json',
  'own-gmail.form-template.json',
  'script-template.schema.json',
  'update-office.script-template.json',
  'workflow-template.schema.json',
];

const manifest = JSON.parse(readFileSync(new URL('./sow-file-manifest.json', import.meta.url), 'utf8'));
const expected = [...files].sort();
if (
  JSON.stringify(Object.keys(manifest).sort()) !== JSON.stringify(expected) ||
  JSON.stringify(readdirSync(sowDir).sort()) !== JSON.stringify(expected)
) {
  throw new Error('P01 supplied-file inventory mismatch.');
}
for (const f of files) {
  const buf = readFileSync(resolve(sowDir, f));
  const hash = createHash('sha256').update(buf).digest('hex');
  if (manifest[f].bytes !== buf.length || manifest[f].sha256 !== hash) {
    throw new Error(`P01 supplied-file integrity mismatch: ${f}`);
  }
  console.log(`HASH ${f} ${buf.length} ${hash}`);
}
console.log('PASS: all 20 supplied files match the original SOW archive manifest.');
