#!/usr/bin/env node

// HAR-692: the bridge's sync_call_notes mirrors get_call_notes into one folder, resumes from the saved cursor,
// rewrites a file only when it changed, renames on a title change, and keeps the credential in the config.
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { syncCallNotes } from './call-notes.mjs';

const work = mkdtempSync(join(tmpdir(), 'harvest-notes-'));
const token = `hvst_live_${'b'.repeat(43)}`;
const note = (n, extra = {}) => ({
  id: `${'c'.repeat(23)}${n}`, filename: `2026-12-1${n}-call-${n}-cccc${n}.md`, title: `Call ${n}`,
  date: `2026-12-1${n}T10:00:00.000Z`, url: `https://tryharvest.ai/recordings/${n}`, markdown: `# Call ${n}\n`, ...extra,
});

try {
  // 1. Library: backfill in pages, cursor saved, credential kept.
  const configFile = join(work, 'config.json');
  writeFileSync(configFile, JSON.stringify({ token, api_url: 'https://tryharvest.ai' }));
  const folder = join(work, 'calls');
  const pages = { '': { notes: [note(1), note(2)], next_cursor: 'p1', has_more: true }, p1: { notes: [note(3)], next_cursor: 'p2', has_more: false } };
  const asked = [];
  const fetchPage = async (args) => { asked.push(args.cursor ?? ''); return { status: 'ok', ...(pages[args.cursor ?? ''] ?? { notes: [], next_cursor: args.cursor, has_more: false }) }; };

  assert.deepEqual(await syncCallNotes({ fetchPage, path: configFile }), {
    status: 'no_folder', hint: 'Ask the user which folder their call notes should go to, then call sync_call_notes with folder.' });
  const first = await syncCallNotes({ fetchPage, folder, path: configFile });
  assert.deepEqual(first, { status: 'ok', folder: resolve(folder), written: 3, unchanged: 0, calls_in_folder: 3 });
  assert.deepEqual(asked, ['', 'p1']);
  assert.deepEqual(readdirSync(folder).sort(), [note(1).filename, note(2).filename, note(3).filename]);
  const saved = JSON.parse(readFileSync(configFile, 'utf8'));
  assert.equal(saved.token, token, 'the credential survives');
  assert.equal(saved.call_notes.cursor, 'p2');

  // 2. Catch-up from the cursor: a changed call is rewritten, a renamed one moves, an unchanged one is left alone.
  asked.length = 0;
  pages.p2 = { notes: [note(1, { markdown: '# Call 1\n\n## Summary\nShip Friday.\n' }), note(2, { filename: '2026-12-12-renamed-cccc2.md' }), note(3)],
    next_cursor: 'p3', has_more: false };
  const second = await syncCallNotes({ fetchPage, path: configFile });
  assert.deepEqual(asked, ['p2']);
  assert.deepEqual({ written: second.written, unchanged: second.unchanged, calls: second.calls_in_folder }, { written: 2, unchanged: 1, calls: 3 });
  assert.match(readFileSync(join(folder, note(1).filename), 'utf8'), /Ship Friday/);
  assert.ok(!existsSync(join(folder, note(2).filename)) && existsSync(join(folder, '2026-12-12-renamed-cccc2.md')));

  // 3. Unsafe names stay inside the folder; a server failure is reported, not swallowed.
  await syncCallNotes({ path: configFile, fetchPage: async () => ({ status: 'ok', notes: [note(4, { filename: '../../evil:name.md' })], next_cursor: 'p4', has_more: false }) });
  assert.ok(existsSync(join(folder, 'evil-name.md')));
  await assert.rejects(syncCallNotes({ path: configFile, fetchPage: async () => ({ status: 'failed', reason: 'call_notes_unavailable' }) }), /call_notes_unavailable/);

  // 4. A new folder starts over, so every earlier call is copied in again.
  asked.length = 0;
  const other = await syncCallNotes({ fetchPage, folder: join(work, 'other'), path: configFile });
  assert.equal(asked[0], '');
  assert.equal(other.written, 3);

  // 5. Through the bridge: sync_call_notes is listed and calls get_call_notes on Harvest.
  const calls = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST') { res.writeHead(req.url === '/client/harvest-hosted.json' ? 404 : 405).end(); return; }
    let body = '';
    for await (const chunk of req) body += chunk;
    const message = JSON.parse(body);
    res.setHeader('Content-Type', 'application/json');
    const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
    if (message.method === 'initialize') {
      res.setHeader('Mcp-Session-Id', 'notes');
      reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'notes-fixture', version: '1' } });
    } else if (message.method === 'tools/call') {
      calls.push(message.params);
      const page = { status: 'ok', notes: [note(5)], next_cursor: 'b1', has_more: false };
      reply({ content: [{ type: 'text', text: JSON.stringify(page) }], structuredContent: page });
    } else res.writeHead(202).end();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const bridgeConfig = join(work, 'bridge-config.json');
  const client = new Client({ name: 'notes-check', version: '1' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve(import.meta.dirname, 'channel-bridge.bundle.mjs'), '--url', `http://127.0.0.1:${server.address().port}/mcp`],
      env: { ...process.env, HARVEST_TOKEN: token, HARVEST_CONFIG_PATH: bridgeConfig },
      stderr: 'pipe',
    }));
    const { tools } = await client.listTools();
    assert.ok(tools.some((tool) => tool.name === 'sync_call_notes'));
    const bridgeFolder = join(work, 'bridge-calls');
    const result = await client.callTool({ name: 'sync_call_notes', arguments: { folder: bridgeFolder } });
    assert.equal(result.structuredContent.status, 'ok');
    assert.equal(result.structuredContent.written, 1);
    assert.deepEqual(calls, [{ name: 'get_call_notes', arguments: { limit: 10 } }]);
    assert.equal(readFileSync(join(bridgeFolder, note(5).filename), 'utf8'), note(5).markdown);
    assert.equal(JSON.parse(readFileSync(bridgeConfig, 'utf8')).call_notes.cursor, 'b1');
  } finally {
    await client.close().catch(() => undefined);
    server.close();
  }
  console.log('call notes sync: ok');
} finally {
  rmSync(work, { recursive: true, force: true });
}
