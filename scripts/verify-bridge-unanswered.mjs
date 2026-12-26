#!/usr/bin/env node
// HAR-584: tools/list must always be answered. The bridge answers initialize and tools/list locally, without any
// request to the Harvest server or the participant gateway; a call to a server that is down names the failure.

import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const held = [];
let hangingHits = 0;
// Answers initialize, then holds the SSE GET and tools/list open forever (what Node 26 saw from prod).
const hanging = createServer(async (req, res) => {
  hangingHits += 1;
  if (req.method !== 'POST') { held.push(res); return; }
  let text = '';
  for await (const chunk of req) text += chunk;
  const message = JSON.parse(text);
  if (message.method === 'initialize') {
    res.setHeader('Content-Type', 'application/json');
    res.setHeader('Mcp-Session-Id', 'session-1');
    res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {
      protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' },
    } }));
  } else if (message.method === 'tools/list') {
    held.push(res);
  } else {
    res.writeHead(202).end();
  }
});
let gatewayHits = 0;
const gateway = createServer((req, res) => { gatewayHits += 1; res.end(); });
const closed = createServer();

async function check(url, label) {
  const stderr = [];
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, 'channel-bridge.bundle.mjs'), '--url', url,
      '--participant-gateway-url', `http://127.0.0.1:${gateway.address().port}`],
    env: { ...process.env, HARVEST_TOKEN: `hvst_live_${'a'.repeat(43)}` },
    stderr: 'pipe',
  });
  transport.stderr.on('data', (chunk) => stderr.push(String(chunk)));
  const client = new Client({ name: 'bridge-unanswered-check', version: '1' });
  try {
    let started = Date.now();
    await client.connect(transport, { timeout: 3_000 });
    const initializeMs = Date.now() - started;
    started = Date.now();
    const { tools } = await client.listTools(undefined, { timeout: 3_000 });
    const listMs = Date.now() - started;
    assert.ok(tools.some((tool) => tool.name === 'join_meeting'), label);
    assert.deepEqual(tools.slice(-3).map((tool) => tool.name), ['harvest_more', 'turn_ended', 'context_compacted'], label);
    assert.doesNotMatch(stderr.join(''), /connecting to/, label);
    if (label === 'server down') {
      await assert.rejects(client.callTool({ name: 'join_meeting', arguments: {} }), /did not answer from this machine/);
    }
    console.log(`${label}: initialize ${initializeMs} ms, tools/list ${listMs} ms`);
  } finally {
    await client.close().catch(() => undefined);
  }
}

try {
  for (const server of [hanging, gateway, closed]) await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const closedPort = closed.address().port;
  await new Promise((done) => closed.close(done));
  await check(`http://127.0.0.1:${hanging.address().port}/mcp`, 'tools/list hangs');
  assert.equal(hangingHits, 0, 'initialize and tools/list never reach the Harvest server');
  await check(`http://127.0.0.1:${closedPort}/mcp`, 'server down');
  assert.equal(gatewayHits, 0, 'the bridge must not touch the participant gateway at startup');
  console.log('PASS bridge_unanswered=green tools_listed_locally=green server_hits=0 gateway_hits=0');
} finally {
  for (const res of held) res.destroy();
  hanging.closeAllConnections?.();
  await Promise.all([hanging, gateway].map((server) => new Promise((done) => server.close(done))));
}
