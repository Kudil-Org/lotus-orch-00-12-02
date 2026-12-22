// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { resolve } from 'node:path';
import { runBringDown } from './commands/bring-down.js';
import { runBringUp } from './commands/bring-up.js';
import {
  cmdCheck,
  cmdCustomers,
  cmdInvite,
  cmdRegister,
  cmdReport,
  cmdRestart,
  cmdUpdate,
} from './commands/operations.js';
import { OrchCliError } from './http-client.js';

function getFlag(args: string[], flag: string): string {
  const idx = args.indexOf(flag);
  const val = idx >= 0 ? args[idx + 1] : undefined;
  if (!val || val.startsWith('--')) {
    throw new OrchCliError(`Missing value for ${flag}`);
  }
  return val;
}

export async function main(argv: string[]): Promise<void> {
  const [command, ...rest] = argv;
  const repoRoot = resolve(import.meta.dirname, '../../..');

  try {
    process.loadEnvFile(resolve(repoRoot, '.env'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }

  switch (command) {
    case 'bring-up':
      await runBringUp(repoRoot);
      break;
    case 'register':
      await cmdRegister(getFlag(rest, '--kind'), getFlag(rest, '--file'));
      break;
    case 'invite':
      await cmdInvite(getFlag(rest, '--name'), getFlag(rest, '--email'), getFlag(rest, '--workflow'));
      break;
    case 'customers':
      await cmdCustomers();
      break;
    case 'check':
      if (!rest[0]) throw new OrchCliError('Customer GUID is required.');
      await cmdCheck(rest[0]);
      break;
    case 'update':
      if (!rest[0]) throw new OrchCliError('Customer GUID is required.');
      await cmdUpdate(rest[0]);
      break;
    case 'restart':
      if (!rest[0]) throw new OrchCliError('Customer GUID is required.');
      await cmdRestart(rest[0]);
      break;
    case 'report':
      if (!rest[0]) throw new OrchCliError('Customer GUID is required.');
      await cmdReport(rest[0]);
      break;
    case 'bring-down':
      await runBringDown(repoRoot, rest.includes('--resume'));
      break;
    default:
      throw new OrchCliError(
        'Usage: orch <bring-up|register|invite|customers|check|update|restart|report|bring-down>',
      );
  }
}

main(process.argv.slice(2)).catch((err: unknown) => {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(msg);
  process.exitCode = 1;
});
