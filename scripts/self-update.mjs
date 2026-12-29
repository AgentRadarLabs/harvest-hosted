// HAR-587 A: the bridge installs a newer published client by itself, between calls, with that release's own
// installer (--upgrade refuses edited files and keeps a backup). The running bridge keeps its code; the new one
// loads at the next session start.

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { gunzipSync } from 'node:zlib';

/** True when dotted numeric `version` is below `required`. */
export function versionBelow(version, required) {
  const have = version.split('.').map(Number);
  const need = required.split('.').map(Number);
  const index = need.findIndex((part, i) => (have[i] ?? 0) !== part);
  return index >= 0 && (have[index] ?? 0) < need[index];
}

/** The real path, or `path` itself when it does not exist (a runtime that is not installed). */
function realPath(path) {
  try { return realpathSync(path); } catch { return path; }
}

/**
 * The runtime whose installed skill directory holds this bridge, or null for any other copy (a package, a test).
 * Real paths: Node reports the bridge's own path with links resolved, while the config directory may be a link.
 */
export function installedRuntime(bridgePath, env = process.env) {
  const directory = dirname(realPath(resolve(bridgePath)));
  const homes = {
    'claude-code': resolve(env.CLAUDE_CONFIG_DIR || resolve(homedir(), '.claude'), 'skills', 'harvest'),
    codex: resolve(env.CODEX_HOME || resolve(homedir(), '.codex'), 'skills', 'harvest'),
  };
  return Object.keys(homes).find((runtime) => realPath(homes[runtime]) === directory) ?? null;
}

/** Where the release is published. A gateway host (gateway-staging.tryharvest.ai) serves /mcp only, so its bridges read the website. */
export function releaseUrl(mcpUrl) {
  const gateway = /^gateway[a-z0-9-]*\.tryharvest\.ai$/.test(new URL(mcpUrl).hostname);
  return new URL('/client/harvest-hosted.json', gateway ? 'https://tryharvest.ai' : mcpUrl);
}

/** The published release: { version, tarball, sha256, minimum }. */
export async function fetchRelease(url, fetchImpl) {
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(10_000) });
  if (!response.ok) throw new Error(`release manifest HTTP ${response.status}`);
  const release = await response.json();
  const semver = /^\d+\.\d+\.\d+$/;
  if (!semver.test(release?.version) || !/^[0-9a-f]{64}$/.test(release.sha256) || typeof release.tarball !== 'string'
    || (release.minimum !== undefined && !semver.test(release.minimum))) {
    throw new Error('release manifest is invalid');
  }
  return release;
}

/** Downloads the release, checks it against the published sha256, and runs its installer with --upgrade. */
export async function installRelease(release, runtime, fetchImpl) {
  const response = await fetchImpl(release.tarball, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`tarball HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  const actual = createHash('sha256').update(bytes).digest('hex');
  if (actual !== release.sha256) throw new Error(`tarball sha256 ${actual} does not match the published ${release.sha256}`);
  const root = mkdtempSync(resolve(tmpdir(), 'harvest-update-'));
  try {
    extractTar(gunzipSync(bytes), root);
    const installer = resolve(root, 'package', 'scripts', 'install.mjs');
    await promisify(execFile)(process.execPath, [installer, '--runtime', runtime, '--upgrade'], { timeout: 120_000 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** Regular files of a ustar archive (what npm pack writes), refusing any path outside `root`. */
function extractTar(tar, root) {
  const text = (start, end) => tar.toString('utf8', start, end).replace(/\0[\s\S]*$/, '');
  for (let offset = 0; offset + 512 <= tar.length;) {
    const name = text(offset, offset + 100);
    if (!name) break;
    const prefix = text(offset + 345, offset + 500);
    const size = parseInt(text(offset + 124, offset + 136).trim() || '0', 8);
    const path = resolve(root, prefix ? `${prefix}/${name}` : name);
    if (!path.startsWith(root + sep)) throw new Error(`unsafe path in tarball: ${name}`);
    if (tar[offset + 156] === 48 || tar[offset + 156] === 0) {
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, tar.subarray(offset + 512, offset + 512 + size));
    }
    offset += 512 + Math.ceil(size / 512) * 512;
  }
}
