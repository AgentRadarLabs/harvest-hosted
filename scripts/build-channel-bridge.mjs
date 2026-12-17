#!/usr/bin/env node

import { build } from 'esbuild';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const root = resolve(import.meta.dirname, '..');

/**
 * Bundles the bridge. With `version`, builds a hosted release: the entry is scripts/channel-bridge.release.mjs (the
 * name every hosted release since 0.2.15 was built under, kept so their bytes reproduce) with CLIENT_VERSION set.
 * `readSource` supplies each scripts/*.mjs file (default: the working tree), e.g. from an older commit.
 */
export async function buildBridge({ outfile, version, readSource = (path) => readFileSync(resolve(root, path), 'utf8') } = {}) {
  const entry = version ? 'scripts/channel-bridge.release.mjs' : 'scripts/channel-bridge.mjs';
  await build({
    absWorkingDir: root,
    entryPoints: [resolve(root, entry)],
    outfile: outfile ?? resolve(root, 'scripts', 'channel-bridge.bundle.mjs'),
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node18',
    legalComments: 'none',
    sourcemap: false,
    banner: {
      js: "import { createRequire as __harvestCreateRequire } from 'node:module'; "
        + 'const require = __harvestCreateRequire(import.meta.url);',
    },
    plugins: [{
      name: 'harvest-sources',
      setup(builder) {
        builder.onResolve({ filter: /channel-bridge\.release\.mjs$/ }, (args) => ({ path: args.path }));
        builder.onLoad({ filter: /[\\/]scripts[\\/][^\\/]+\.json$/ }, (args) => (
          { contents: readSource(`scripts/${args.path.split(/[\\/]/).pop()}`), loader: 'json' }));
        builder.onLoad({ filter: /[\\/]scripts[\\/][^\\/]+\.mjs$/ }, (args) => {
          const path = `scripts/${args.path.split(/[\\/]/).pop()}`;
          if (path !== 'scripts/channel-bridge.release.mjs') return { contents: readSource(path), loader: 'js' };
          const source = readSource('scripts/channel-bridge.mjs');
          const versioned = source.replace(/const CLIENT_VERSION = '[^']*';/, `const CLIENT_VERSION = '${version}';`);
          if (versioned === source && !source.includes(`const CLIENT_VERSION = '${version}';`)) {
            throw new Error('CLIENT_VERSION constant not found in scripts/channel-bridge.mjs');
          }
          return { contents: versioned, loader: 'js' };
        });
      },
    }],
  });
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) await buildBridge();
