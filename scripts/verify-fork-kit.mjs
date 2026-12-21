#!/usr/bin/env node

// The Claude Code fork kit (skills/harvest/fork) passes its own offline selftest: script syntax, URL validation,
// isolation flags in the generated command, no secrets. It never launches Claude.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';

const selftest = resolve(import.meta.dirname, '..', 'skills', 'harvest', 'fork', 'selftest.sh');
// On Windows `bash` on PATH is often WSL's; the kit targets Git Bash there, as Claude Code does.
const gitBash = [process.env.HARVEST_GIT_BASH, 'C:\\Program Files\\Git\\bin\\bash.exe'].find((path) => path && existsSync(path));
const bash = process.platform === 'win32' ? gitBash : 'bash';
if (!bash) {
  console.log('SKIP fork kit selftest: Git Bash not found');
} else {
  const out = execFileSync(bash, [selftest], { encoding: 'utf8', env: process.env });
  if (!out.includes('selftest: PASS')) throw new Error(`fork kit selftest failed:\n${out}`);
  console.log('PASS fork kit selftest');
}
