// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const lock = JSON.parse(readFileSync(resolve(root, 'package-lock.json'), 'utf8'));

const rows = [];
const seen = new Set();

for (const [pkgPath, meta] of Object.entries(lock.packages ?? {})) {
  if (meta.link || !pkgPath || !pkgPath.includes('node_modules/')) continue;
  const name = pkgPath.split('node_modules/').pop();
  const version = meta.version ?? 'unknown';
  const license = meta.license ?? 'See package';
  const key = `${name}@${version}`;
  if (seen.has(key)) continue;
  seen.add(key);
  rows.push({ name, version, license });
}

rows.sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));

const lines = [
  '<!-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential. -->',
  '# Repository Open-Source Component Preamble (H02)',
  '',
  'Per SOW 00/12/02 (pp. 1, 7, 46), the open-source components below are used unmodified under their respective licenses.',
  '',
  '## Backend Container Images (`sow/orch.compose.yaml`)',
  '',
  '| Component | Image & Tag | License |',
  '|---|---|---|',
  '| Windmill | `ghcr.io/windmill-labs/windmill:1.914.0` | AGPL-3.0 |',
  '| PostgreSQL | `postgres:18.7` | PostgreSQL License |',
  '| ClickHouse | `clickhouse/clickhouse-server:26.8.68.13` | Apache-2.0 |',
  '',
  '## Infrastructure Tooling (`infra/versions.tf`)',
  '',
  '| Component | Version | License |',
  '|---|---|---|',
  '| OpenTofu | `1.13.12` | MPL-2.0 |',
  '| OpenTofu AWS Provider (`hashicorp/aws`) | `6.75.0` | MPL-2.0 |',
  '| OpenTofu Archive Provider (`hashicorp/archive`) | `2.8.1` | MPL-2.0 |',
  '| OpenTofu Random Provider (`hashicorp/random`) | `3.9.1` | MPL-2.0 |',
  '',
  '## Windmill runtime dependency',
  '',
  '| Package | Version | License |',
  '|---|---|---|',
  '| `windmill-client` | `1.908.1` | Apache-2.0 |',
  '',
  '## Node.js / TypeScript Packages (`package-lock.json`)',
  '',
  '| Package | Version | License |',
  '|---|---|---|',
  ...rows.map((r) => `| \`${r.name}\` | \`${r.version}\` | ${r.license} |`),
  '',
];

writeFileSync(resolve(root, 'PREAMBLE.md'), lines.join('\n'), 'utf8');
console.log(`Generated PREAMBLE.md with ${rows.length} npm packages.`);
