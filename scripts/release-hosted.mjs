#!/usr/bin/env node

// Cuts a hosted client release from tracked files only: node scripts/release-hosted.mjs <x.y.z> [out-dir]
//
// Writes to out-dir (default dist/hosted): harvest-hosted-<v>.tgz, harvest-skill-<v>.md (byte-identical to the
// tarball's SKILL.md) and harvest-hosted.json (the manifest bridges read to update themselves). In the repo it then
// records the release in releases.json, adds this release's installed SKILL.md and bridge hashes to install.mjs
// (so the next release's --upgrade accepts them) and pins README.md to the new URL. Commit those three files.
// The npm package version in package.json stays as it is: the hosted line is versioned here.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { buildBridge } from './build-channel-bridge.mjs';

const root = resolve(import.meta.dirname, '..');
const [version, outArg] = process.argv.slice(2);
if (!/^\d+\.\d+\.\d+$/.test(version ?? '')) fail('usage: node scripts/release-hosted.mjs <x.y.z> [out-dir]');
const out = resolve(outArg ?? resolve(root, 'dist', 'hosted'));
const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
if (git('status', '--porcelain', '--untracked-files=no')) fail('commit or stash tracked changes first: the release records HEAD');
const releasesPath = resolve(root, 'releases.json');
const releases = JSON.parse(readFileSync(releasesPath, 'utf8'));
if (releases.releases[version]) fail(`${version} is already released`);
const tarballUrl = `https://tryharvest.ai/client/harvest-hosted-${version}.tgz`;
const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

const pkg = JSON.parse(git('show', 'HEAD:package.json'));
const stage = mkdtempSync(resolve(tmpdir(), 'harvest-release-'));
try {
  const staged = resolve(stage, 'package');
  // From the commit, not the working tree, so line endings and stray edits never reach a release.
  const tracked = (file) => execFileSync('git', ['show', `HEAD:${file}`], { cwd: root, maxBuffer: 64 << 20 });
  for (const file of [...pkg.files, 'package.json']) {
    mkdirSync(dirname(resolve(staged, file)), { recursive: true });
    writeFileSync(resolve(staged, file), tracked(file));
  }
  const edit = (file, change) => writeFileSync(resolve(staged, file), change(readFileSync(resolve(staged, file), 'utf8')));
  edit('package.json', (text) => text.replace(/"version": "[^"]+"/, `"version": "${version}"`));
  edit('plugin.json', (text) => text.replace(/"version": "[^"]+"/, `"version": "${version}"`));
  edit('README.md', pinTarball);
  edit('skills/harvest/SKILL.md', (text) => pinTarball(text).replaceAll(/harvest-hosted\/\d+\.\d+\.\d+/g, `harvest-hosted/${version}`));
  await buildBridge({ version, outfile: resolve(staged, 'scripts', 'channel-bridge.bundle.mjs'),
    readSource: (file) => tracked(file).toString('utf8') });

  mkdirSync(out, { recursive: true });
  const packed = execFileSync('npm', ['pack', '--ignore-scripts', '--json', '--pack-destination', out, staged],
    { cwd: stage, encoding: 'utf8', shell: process.platform === 'win32' });
  const tarball = resolve(out, `harvest-hosted-${version}.tgz`);
  if (JSON.parse(packed)[0].filename !== `harvest-hosted-${version}.tgz`) fail('npm pack wrote an unexpected file name');
  const skill = readFileSync(resolve(staged, 'skills', 'harvest', 'SKILL.md'));
  const bridge = readFileSync(resolve(staged, 'scripts', 'channel-bridge.bundle.mjs'));
  writeFileSync(resolve(out, `harvest-skill-${version}.md`), skill);
  const record = { commit: git('rev-parse', 'HEAD'), bundle_sha256: sha256(bridge), skill_sha256: sha256(skill),
    tarball_sha256: sha256(readFileSync(tarball)) };
  // Other installed skill files: their hashes go to install.mjs too, so a later release can --upgrade them.
  const installed = Object.fromEntries(pkg.files.filter((file) => /^skills\/harvest\/(fork|claude-plugin)\//.test(file))
    .map((file) => [file.split('/').pop(), sha256(readFileSync(resolve(staged, file)))]));
  // First: it stops the release when install.mjs has no entry for a file, and then nothing is recorded yet.
  rememberInstalled(record, installed);
  writeFileSync(resolve(out, 'harvest-hosted.json'), `${JSON.stringify({
    version, tarball: tarballUrl, sha256: record.tarball_sha256, minimum: releases.minimum }, null, 2)}\n`);

  releases.releases[version] = record;
  writeFileSync(releasesPath, `${JSON.stringify(releases, null, 2)}\n`);
  writeFileSync(resolve(root, 'README.md'), pinTarball(readFileSync(resolve(root, 'README.md'), 'utf8')));
  console.log(JSON.stringify({ version, out, ...record }, null, 2));
} finally {
  rmSync(stage, { recursive: true, force: true });
}

function pinTarball(text) {
  return text.replaceAll(/https:\/\/tryharvest\.ai\/client[-/]harvest-hosted-\d+\.\d+\.\d+\.tgz/g, tarballUrl);
}

/** Appends this release's installed file hashes to KNOWN_INSTALLED_SHA256 in install.mjs. */
function rememberInstalled({ skill_sha256: skill, bundle_sha256: bridge }, others) {
  const path = resolve(root, 'scripts', 'install.mjs');
  let next = readFileSync(path, 'utf8')
    .replace(/('SKILL\.md': \[[^\]]*?)\]/, `$1, '${skill}']`)
    .replace(/('channel-bridge\.mjs': \[[^\]]*?)(\n  \])/, `$1\n    '${bridge}',$2`);
  if (!next.includes(`'${skill}'`) || !next.includes(`'${bridge}',`)) fail('could not update KNOWN_INSTALLED_SHA256');
  for (const [name, hash] of Object.entries(others)) {
    const key = `'${name.replaceAll('.', '\\.')}': \\[`;
    const list = new RegExp(`(${key})([^\\]]*)\\]`);
    if (!list.test(next)) fail(`install.mjs KNOWN_INSTALLED_SHA256 has no entry for ${name}`);
    next = next.replace(list, (whole, head, items) => (items.includes(hash) ? whole
      : `${head}${items.trim() ? `${items}, ` : ''}'${hash}']`));
  }
  writeFileSync(path, next);
}

function fail(message) {
  throw new Error(`release-hosted: ${message}`); // not process.exit: that would skip the cleanup of the stage folder
}
