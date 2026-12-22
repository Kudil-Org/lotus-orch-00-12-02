// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { generateToolsFromOpenApiYaml } from '../packages/shared/dist/index.js';

const root = resolve(import.meta.dirname, '..');
const yamlContent = readFileSync(resolve(root, 'sow/orch.openapi.yaml'), 'utf8');
const tools = generateToolsFromOpenApiYaml(yamlContent);

// Inline contract files and their local definitions before sending any tool schema.
function inline(node, root) {
  if (!node || typeof node !== 'object') return node;
  if (Array.isArray(node)) return node.map((v) => inline(v, root));
  if (node.$ref?.startsWith('./')) {
    const file = JSON.parse(readFileSync(resolve(sowDir, node.$ref), 'utf8'));
    return inline(file, file);
  }
  if (node.$ref?.startsWith('#/')) {
    const value = node.$ref
      .slice(2)
      .split('/')
      .reduce((obj, k) => obj[k], root);
    if (!value) throw new Error('Missing schema reference');
    return inline(value, root);
  }
  return Object.fromEntries(
    Object.entries(node)
      .filter(([k]) => !['$id', '$schema', '$defs', 'examples'].includes(k))
      .map(([k, v]) => [k, inline(v, root)]),
  );
}
const sowDir = resolve(root, 'sow');
for (const tool of tools) {
  tool.parametersJsonSchema = inline(tool.parametersJsonSchema);
  tool.requestBodySchema = inline(tool.requestBodySchema);
}
if (tools.length !== 14) {
  throw new Error(`Expected 14 authenticated tools from orch.openapi.yaml, got ${tools.length}`);
}

const outPath = resolve(root, 'packages/ui/src/generated/openapi-tools.json');
mkdirSync(dirname(outPath), { recursive: true });
writeFileSync(outPath, JSON.stringify(tools, null, 2), 'utf8');
console.log(`Generated ${tools.length} OpenAPI tools -> ${outPath}`);
