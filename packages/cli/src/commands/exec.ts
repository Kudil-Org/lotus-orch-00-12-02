// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

export function resolveTofuBinary(): string {
  const fromEnv = process.env.TOFU_BIN?.trim();
  if (fromEnv) return fromEnv;
  if (process.platform === 'win32' && process.env.LOCALAPPDATA) {
    const wingetPath = join(
      process.env.LOCALAPPDATA,
      'Microsoft',
      'WinGet',
      'Packages',
      'OpenTofu.Tofu_Microsoft.Winget.Source_8wekyb3d8bbwe',
      'tofu.exe',
    );
    if (existsSync(wingetPath)) return wingetPath;
  }
  return 'tofu';
}

export function runCommand(cmd: string, args: string[], cwd: string, inheritStdio = false): string {
  const resolved = cmd === 'npm' && process.platform === 'win32' ? 'npm.cmd' : cmd === 'tofu' ? resolveTofuBinary() : cmd;
  const out = execFileSync(resolved, args, {
    cwd,
    encoding: 'utf8',
    shell: process.platform === 'win32' && resolved.endsWith('.cmd'),
    stdio: inheritStdio ? 'inherit' : ['ignore', 'pipe', 'pipe'],
  });
  return typeof out === 'string' ? out : '';
}
