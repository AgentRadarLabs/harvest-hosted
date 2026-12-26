#!/usr/bin/env node

// The latest hosted release rebuilds byte for byte from its recorded commit, and this installer upgrades it.
// Needs the git history (CI checks out with fetch-depth 0). If a dependency bump changes the bundle, this fails
// until the next release is cut and recorded.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { buildBridge } from './build-channel-bridge.mjs';

const root = resolve(import.meta.dirname, '..');
const { releases } = JSON.parse(readFileSync(resolve(root, 'releases.json'), 'utf8'));
const [version, record] = Object.entries(releases)
  .sort(([a], [b]) => a.split('.').map(Number).reduce((order, part, i) => order || part - Number(b.split('.')[i]), 0))
  .at(-1);
const out = mkdtempSync(resolve(tmpdir(), 'harvest-verify-release-'));
try {
  const outfile = resolve(out, 'bundle.mjs');
  await buildBridge({ outfile, version,
    readSource: (path) => execFileSync('git', ['show', `${record.commit}:${path}`], { cwd: root, encoding: 'utf8' }) });
  assert.equal(createHash('sha256').update(readFileSync(outfile)).digest('hex'), record.bundle_sha256,
    `rebuilding ${version} from ${record.commit} must reproduce the published bundle`);
} finally {
  rmSync(out, { recursive: true, force: true });
}
const installer = readFileSync(resolve(root, 'scripts', 'install.mjs'), 'utf8');
assert.ok(installer.includes(`'${record.skill_sha256}'`) && installer.includes(`'${record.bundle_sha256}'`),
  `install.mjs must know the files ${version} installed, or --upgrade from it fails`);
// The other installed skill files, as release-hosted.mjs records them. Releases before claude-plugin/ was tracked have
// no plugin file here; verify-claude-install.mjs upgrades from theirs.
const released = (path) => execFileSync('git', ['show', `${record.commit}:${path}`], { cwd: root });
const others = JSON.parse(released('package.json')).files.filter((file) => /^skills\/harvest\/(fork|claude-plugin)\//.test(file));
for (const file of others) {
  const known = installer.match(new RegExp(`'${file.split('/').pop().replaceAll('.', '\\.')}': \\[([^\\]]*)\\]`))?.[1] ?? '';
  assert.ok(known.includes(`'${createHash('sha256').update(released(file)).digest('hex')}'`),
    `install.mjs must know the ${file} that ${version} installed, or --upgrade from it fails`);
}
console.log(`PASS release ${version} reproduces byte for byte from ${record.commit.slice(0, 7)}; installer upgrades it (${2 + others.length} files)`);
