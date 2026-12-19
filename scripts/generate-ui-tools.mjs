// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { generateToolsFromOpenApiYaml } from '../packages/shared/dist/index.js';

const root = resolve(import.meta.dirname, '..');
const yamlContent = readFileSync(resolve(root, 'sow/orch.openapi.yaml'), 'utf8');
const tools = generateToolsFromOpenApiYaml(yamlContent);

if (tools.length !== 14) {
  throw new Error(`Expected 14 authenticated tools from orch.openapi.yaml, got ${tools.length}`);
}

const outPath = resolve(root, 'packages/ui/src/generated/openapi-tools.json');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(tools, null, 2), 'utf8');
console.log(`Generated ${tools.length} OpenAPI tools -> ${outPath}`);
