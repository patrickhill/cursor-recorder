// Per-machine Python venv with the Quartz bindings the engine needs. It lives
// under ~/Library/Caches so every project consuming this package shares one
// venv — no per-project Python setup.
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

const VENV = join(homedir(), 'Library', 'Caches', 'cursor-recorder', 'venv');
const PYTHON = join(VENV, 'bin', 'python');

function run(cmd, args, what) {
  const r = spawnSync(cmd, args, { stdio: 'inherit' });
  if (r.error || r.status !== 0) {
    throw new Error(`cursor-recorder: failed to ${what}${r.error ? ` (${r.error.message})` : ''}`);
  }
}

// Returns the venv's python path, creating the venv and installing
// pyobjc-framework-Quartz on first use (or after a broken install).
export function ensureVenv() {
  if (!existsSync(PYTHON)) {
    console.log(`One-time setup: creating Python venv at ${VENV}…`);
    mkdirSync(dirname(VENV), { recursive: true });
    run('python3', ['-m', 'venv', VENV], 'create the venv (is python3 on your PATH?)');
  }
  const check = spawnSync(PYTHON, ['-c', 'import Quartz'], { stdio: 'ignore' });
  if (check.status !== 0) {
    console.log('One-time setup: installing pyobjc-framework-Quartz into the venv…');
    run(PYTHON, ['-m', 'pip', 'install', '--quiet', 'pyobjc-framework-Quartz'],
      'install the Quartz bindings');
  }
  return PYTHON;
}
