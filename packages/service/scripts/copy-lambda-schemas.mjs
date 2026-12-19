// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

const sowDir = resolve(process.cwd(), '../../sow');
const outDir = resolve(process.cwd(), 'dist-lambda/sow');
mkdirSync(outDir, { recursive: true });
for (const entry of readdirSync(sowDir)) {
  if (entry.endsWith('.schema.json')) {
    copyFileSync(join(sowDir, entry), join(outDir, entry));
  }
}
console.log('Copied SOW schemas into dist-lambda/sow.');
