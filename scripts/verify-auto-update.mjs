#!/usr/bin/env node

// HAR-587 A: an installed bridge updates itself between calls (published manifest, sha256 checked, the release's own
// installer with --upgrade). A release never interrupts a meeting; only a client below the published minimum is refused.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { delimiter, resolve } from 'node:path';
import { gzipSync } from 'node:zlib';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { fetchRelease, installRelease, installedRuntime, releaseUrl } from './self-update.mjs';

const bundle = resolve(import.meta.dirname, 'channel-bridge.bundle.mjs');
const { version } = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));
assert.ok(readFileSync(bundle, 'utf8').includes(`CLIENT_VERSION = "${version}"`),
  'bridge CLIENT_VERSION must equal package.json version, or clients report a stale version');
const next = `${Number(version.split('.')[0]) + 1}.0.0`;
const root = mkdtempSync(resolve(tmpdir(), 'harvest-auto-update-'));
const log = resolve(root, 'installed.log');

/** npm-pack-like .tgz whose installer only records how it was run. */
function tgz(files) {
  const parts = [];
  for (const [name, text] of Object.entries(files)) {
    const body = Buffer.from(text);
    const header = Buffer.alloc(512);
    header.write(name, 0);
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
    header[156] = 48;
    header.write('ustar\0', 257);
    parts.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  }
  return gzipSync(Buffer.concat([...parts, Buffer.alloc(1024)]));
}
const tarball = tgz({ 'package/scripts/install.mjs':
  `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, process.argv.slice(2).join(' ') + '\\n');\n` });

let manifest = null;
const called = [];
const server = createServer(async (req, res) => {
  if (req.url === '/client/harvest-hosted.json') {
    if (!manifest) { res.writeHead(404).end(); return; }
    res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(manifest));
    return;
  }
  if (req.url === '/client/next.tgz') { res.writeHead(200).end(tarball); return; }
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  res.setHeader('Content-Type', 'application/json');
  const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  if (message.method === 'initialize') {
    res.setHeader('Mcp-Session-Id', 'update');
    reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'update-fixture', version: '1' } });
  } else if (message.method === 'tools/call') {
    called.push(message.params.name);
    reply({ content: [{ type: 'text', text: 'ok' }] });
  } else res.writeHead(202).end();
});

const release = (overrides = {}) => ({
  version: next,
  tarball: `http://127.0.0.1:${server.address().port}/client/next.tgz`,
  sha256: createHash('sha256').update(tarball).digest('hex'),
  ...overrides,
});
const installs = () => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
const settle = async (check, what) => {
  for (let i = 0; i < 100 && !check(); i += 1) await new Promise((done) => setTimeout(done, 100));
  assert.ok(check(), what);
};

/** A bridge installed as the Claude Code skill in a throwaway CLAUDE_CONFIG_DIR. */
async function startInstalledBridge(name) {
  const config = resolve(root, name);
  const skill = resolve(config, 'skills', 'harvest');
  mkdirSync(skill, { recursive: true });
  copyFileSync(bundle, resolve(skill, 'channel-bridge.mjs'));
  const stderr = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(skill, 'channel-bridge.mjs'), '--url', `http://127.0.0.1:${server.address().port}/mcp`],
    env: { ...process.env, CLAUDE_CONFIG_DIR: config, HARVEST_TOKEN: `hvst_live_${'a'.repeat(43)}` },
    stderr: 'pipe',
  });
  transport.stderr.on('data', (chunk) => stderr.push(String(chunk)));
  const client = new Client({ name: 'auto-update-fixture', version: '1' });
  await client.connect(transport);
  const call = (tool) => client.callTool({ name: tool, arguments: {} });
  return { client, call, stderr: () => stderr.join('') };
}

async function updatesOnGatewayHost() {
  const repo = resolve(import.meta.dirname, '..');
  const home = resolve(root, 'gateway-home');
  const bin = resolve(home, 'bin');
  mkdirSync(bin, { recursive: true });
  const codexEntry = resolve(home, 'codex-entry.json');
  // `codex mcp get` prints the saved entry; `mcp add` must not run in an update.
  writeFileSync(resolve(bin, 'codex.cjs'), `if (process.argv[3] !== 'get') process.exit(2);\nprocess.stdout.write(require('node:fs').readFileSync(${JSON.stringify(codexEntry)}));\n`);
  writeFileSync(resolve(bin, 'codex.cmd'), `@"${process.execPath}" "%~dp0codex.cjs" %*\r\n`);
  writeFileSync(resolve(bin, 'codex'), `#!/bin/sh\nexec "${process.execPath}" "${resolve(bin, 'codex.cjs')}" "$@"\n`);
  chmodSync(resolve(bin, 'codex'), 0o755);
  Object.assign(process.env, { HOME: home, USERPROFILE: home, CLAUDE_CONFIG_DIR: resolve(home, 'claude'), CODEX_HOME: resolve(home, 'codex'),
    PATH: `${bin}${delimiter}${process.env.PATH}` });
  const read = (file) => readFileSync(resolve(repo, file), 'utf8');
  const installs = {
    'claude-code': { dir: resolve(home, 'claude', 'skills', 'harvest'), config: resolve(home, 'claude', '.claude.json'),
      entry: (server) => ({ mcpServers: { 'harvest-hosted': { type: 'stdio', env: {}, ...server } } }) },
    codex: { dir: resolve(home, 'codex', 'skills', 'harvest'), config: codexEntry,
      entry: (server) => ({ name: 'harvest-hosted', enabled: true, transport: { type: 'stdio', env: null, ...server } }) },
  };
  const save = ({ dir, config, entry }, url) => {
    const text = JSON.stringify(entry({ command: process.execPath, args: [resolve(dir, 'channel-bridge.mjs'), '--url', url] }));
    mkdirSync(resolve(config, '..'), { recursive: true });
    writeFileSync(config, text);
    return text;
  };
  // The next release: another SKILL.md, and an installer that knows the files of this one, as release-hosted.mjs writes it.
  const hash = (file) => createHash('sha256').update(read(file)).digest('hex');
  const files = Object.fromEntries(JSON.parse(read('package.json')).files.map((file) => [`package/${file}`, read(file)]));
  files['package/package.json'] = read('package.json');
  files['package/skills/harvest/SKILL.md'] += '\nThe next release.\n';
  files['package/scripts/install.mjs'] = read('scripts/install.mjs').replace("'SKILL.md': [", `'SKILL.md': ['${hash('skills/harvest/SKILL.md')}', `);
  const bytes = tgz(files);
  const published = { version: next, tarball: `https://tryharvest.ai/client/harvest-hosted-${next}.tgz`, sha256: createHash('sha256').update(bytes).digest('hex') };
  const website = async (url) => {
    if (String(url) === 'https://tryharvest.ai/client/harvest-hosted.json') return Response.json(published);
    return String(url) === published.tarball ? new Response(bytes) : new Response('', { status: 404 });
  };
  for (const [runtime, install] of Object.entries(installs)) {
    save(install, 'https://tryharvest.ai/mcp');
    execFileSync(process.execPath, [resolve(repo, 'scripts', 'install.mjs'), '--runtime', runtime], { stdio: 'pipe' });
    const skill = resolve(install.dir, 'SKILL.md');
    const update = async (url) => installRelease(await fetchRelease(releaseUrl(url), website), runtime, website);
    const url = 'https://gateway.tryharvest.ai/mcp';
    const saved = save(install, url);
    await update(url);
    assert.equal(readFileSync(skill, 'utf8'), files['package/skills/harvest/SKILL.md'], `${runtime}: the new skill is installed`);
    assert.equal(readFileSync(install.config, 'utf8'), saved, `${runtime}: the MCP entry stays as it is`);
    for (const foreign of ['https://gateway.tryharvest.ai.example.com/mcp', 'http://gateway.tryharvest.ai/mcp', 'https://example.com/mcp']) {
      save(install, foreign);
      await assert.rejects(update(url), /harvest-hosted/, `${runtime}: ${foreign} is not ours`);
    }
  }
}

const clients = [];
try {
  // 0. A linked config directory is still the installed copy, by its real path or the link; any other copy is not.
  const realConfig = resolve(root, 'real-config');
  const linkedConfig = resolve(root, 'linked-config');
  const installed = resolve(realConfig, 'skills', 'harvest', 'channel-bridge.mjs');
  mkdirSync(resolve(installed, '..'), { recursive: true });
  writeFileSync(installed, '');
  symlinkSync(realConfig, linkedConfig, 'junction'); // a junction needs no privilege on Windows; ignored elsewhere
  const env = { CLAUDE_CONFIG_DIR: linkedConfig, CODEX_HOME: resolve(root, 'absent') };
  assert.equal(installedRuntime(installed, env), 'claude-code', 'real bridge path, linked config directory');
  assert.equal(installedRuntime(resolve(linkedConfig, 'skills', 'harvest', 'channel-bridge.mjs'), { ...env, CLAUDE_CONFIG_DIR: realConfig }),
    'claude-code', 'linked bridge path, real config directory');
  assert.equal(installedRuntime(bundle, env), null, 'a copy outside the skill directories never updates itself');

  // A gateway host has no website: its bridges asked it for the release and got a 404. Every other origin publishes its own.
  for (const [mcp, manifestUrl] of [
    ['https://gateway-staging.tryharvest.ai/mcp', 'https://tryharvest.ai/client/harvest-hosted.json'],
    ['https://tryharvest.ai/mcp', 'https://tryharvest.ai/client/harvest-hosted.json'],
    ['https://staging.tryharvest.ai/mcp', 'https://staging.tryharvest.ai/client/harvest-hosted.json'],
    ['https://gateway.tryharvest.ai.example.com/mcp', 'https://gateway.tryharvest.ai.example.com/client/harvest-hosted.json'],
  ]) assert.equal(releaseUrl(mcp).href, manifestUrl, mcp);

  await new Promise((done) => server.listen(0, '127.0.0.1', done));

  // 1. A release published mid-meeting: no refusal and no update during the call; the update runs after leave.
  const inCall = await startInstalledBridge('in-call');
  clients.push(inCall.client);
  assert.equal((await inCall.call('join_meeting')).content[0].text, 'ok');
  await settle(() => inCall.stderr().includes('release check failed: release manifest HTTP 404'), 'first-call release check');
  manifest = release({ minimum: next });
  for (const tool of ['speak', 'speak', 'get_join_status']) assert.equal((await inCall.call(tool)).content[0].text, 'ok', tool);
  await new Promise((done) => setTimeout(done, 500));
  assert.deepEqual(installs(), [], 'a release must never update a client during a meeting');
  assert.equal((await inCall.call('leave_meeting')).content[0].text, 'ok');
  await settle(() => installs().length === 1, 'the update runs once the meeting ends');
  assert.deepEqual(installs(), ['--runtime claude-code --upgrade']);
  // The bridge logs this once the installer has exited, a moment after the installer wrote its own log.
  await settle(() => inCall.stderr().includes(`installed Harvest ${next}; it loads at the next session start`), 'the installed release is logged');

  // 2. Below the published minimum while idle: the first call reads the release, so meeting calls are refused (leave
  // is not), and it updates in the background.
  const unsafe = await startInstalledBridge('unsafe');
  clients.push(unsafe.client);
  const refused = await unsafe.call('join_meeting');
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, new RegExp(`below the minimum safe version ${next.replaceAll('.', '\\.')}`));
  assert.equal((await unsafe.call('leave_meeting')).content[0].text, 'ok', 'leaving is never refused');
  await settle(() => installs().length === 2, 'idle first-call update');

  // 3. A tarball that does not match the published sha256 is never installed; no minimum means nothing is refused.
  manifest = release({ sha256: '0'.repeat(64) });
  const tampered = await startInstalledBridge('tampered');
  clients.push(tampered.client);
  assert.equal((await tampered.call('join_meeting')).content[0].text, 'ok');
  await settle(() => tampered.stderr().includes('does not match the published'), 'hash mismatch is logged');
  assert.equal(installs().length, 2);

  assert.deepEqual(called.filter((tool) => tool === 'join_meeting').length, 2, 'the unsafe join never reached the server');
  // 4. The whole update of a client on a gateway host, with the real installer: the release is found, its files replace
  // the installed ones and the MCP entry keeps its URL. An entry with a URL that is not ours still stops the update.
  await updatesOnGatewayHost();

  console.log('PASS auto_update=green linked_config=green in_call_uninterrupted=green unsafe_refused=green tampered_refused=green gateway_host_update=green');
} finally {
  await Promise.all(clients.map((client) => client.close().catch(() => undefined)));
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
  rmSync(root, { recursive: true, force: true });
}
