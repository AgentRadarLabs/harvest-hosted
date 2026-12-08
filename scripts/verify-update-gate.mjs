#!/usr/bin/env node

// HAR-487: an outdated bridge refuses meeting calls until updated; current or unreachable check -> allowed.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const bundle = resolve(import.meta.dirname, 'channel-bridge.bundle.mjs');
const { version } = JSON.parse(readFileSync(resolve(import.meta.dirname, '..', 'package.json'), 'utf8'));
assert.ok(readFileSync(bundle, 'utf8').includes(`CLIENT_VERSION = "${version}"`),
  'bridge CLIENT_VERSION must equal package.json version, or clients report a stale version');

let docs;
const called = [];
const server = createServer(async (req, res) => {
  if (req.url === '/docs/agents.md') {
    if (docs === null) { res.writeHead(503).end(); return; }
    res.writeHead(200, { 'Content-Type': 'text/markdown' }).end(`npx --yes https://tryharvest.ai/client-harvest-hosted-${docs}.tgz`);
    return;
  }
  if (req.method !== 'POST') { res.writeHead(405).end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  res.setHeader('Content-Type', 'application/json');
  const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  if (message.method === 'initialize') {
    res.setHeader('Mcp-Session-Id', 'gate');
    reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'gate-fixture', version: '1' } });
  } else if (message.method === 'tools/call') {
    called.push(message.params.name);
    reply({ content: [{ type: 'text', text: 'ok' }] });
  } else res.writeHead(202).end();
});

async function call(name) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [bundle, '--url', `http://127.0.0.1:${server.address().port}/mcp`],
    env: { ...process.env, HARVEST_TOKEN: `hvst_live_${'a'.repeat(43)}` }, stderr: 'pipe',
  });
  const client = new Client({ name: 'update-gate-fixture', version: '1' });
  await client.connect(transport);
  try { return await client.callTool({ name, arguments: {} }); } finally { await client.close(); }
}

const [major, minor, patch] = version.split('.').map(Number);
try {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));

  docs = `${major}.${minor}.${patch + 1}`;
  const refused = await call('join_meeting');
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, new RegExp(`${version} is outdated; ${docs} is current`));
  assert.match(refused.content[0].text, new RegExp(`client-harvest-hosted-${docs}\\.tgz --runtime claude-code --upgrade`));
  assert.deepEqual(called, [], 'an outdated client must not reach the Harvest server');
  assert.equal((await call('leave_meeting')).content[0].text, 'ok', 'leaving is never refused');

  for (docs of [version, `${major}.${minor}.${Math.max(0, patch - 1)}`, null]) {
    assert.equal((await call('join_meeting')).content[0].text, 'ok', `allowed when docs pin ${docs}`);
  }
  assert.deepEqual(called, ['leave_meeting', 'join_meeting', 'join_meeting', 'join_meeting']);
  console.log('update gate verified: outdated refused with update command, current/older/unreachable allowed, leave always allowed');
} finally {
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
