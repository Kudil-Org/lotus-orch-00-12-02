// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import * as yaml from 'js-yaml';

/**
 * Produces an OpenAPI 3.0.3 derivative ONLY when AWS API Gateway import requires 3.0 (SOW R-08.08).
 * sow/orch.openapi.yaml (OpenAPI 3.2.0) remains the untouched contract source of truth.
 */
const root = process.cwd();
const doc = yaml.load(readFileSync(resolve(root, 'sow/orch.openapi.yaml'), 'utf8'));
const copy = structuredClone(doc);
copy.openapi = '3.0.3';
delete copy.jsonSchemaDialect;

const outPath = resolve(root, 'infra/.build/orch.openapi.v30.json');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(copy, null, 2), 'utf8');
console.log(`Exported OpenAPI 3.0.3 derivative -> ${outPath}`);
