#!/usr/bin/env node

// HAR-692: sync_call_notes mirrors get_call_notes into one folder. Checks: state outside the credential config,
// folder kept only after a full first sync, resume from the cursor, edited files never overwritten, renames and
// deletes only for files we wrote unchanged, unsafe names and symlinks refused, and the bridge lists the tool only
// where the server offers get_call_notes, then stops polling when Harvest says it will not work.
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { CallNotesError, readState, syncCallNotes } from './call-notes.mjs';

const work = mkdtempSync(join(tmpdir(), 'harvest-notes-'));
const token = `hvst_live_${'b'.repeat(43)}`;
const id = (n) => `${'c'.repeat(23)}${n}`;
const note = (n, extra = {}) => ({
  id: id(n), filename: `2026-12-1${n}-call-${n}-cccc${n}.md`, title: `Call ${n}`,
  date: `2026-12-1${n}T10:00:00.000Z`, url: `https://tryharvest.ai/recordings/${n}`, markdown: `# Call ${n}\n`, ...extra,
});
const ok = (notes, next_cursor, has_more = false) => ({ status: 'ok', notes, next_cursor, has_more });

try {
  const statePath = join(work, 'call-notes.json');
  const folder = join(work, 'calls');
  const file = (name) => join(folder, name);
  const asked = [];
  let pages = {};
  const fetchPage = async (args) => {
    asked.push(args);
    const page = pages[args.cursor ?? ''];
    if (page instanceof Error) throw page;
    return page ?? ok([], args.cursor ?? null);
  };

  // 1. No folder yet: ask the user. A failed first sync keeps the folder pending, never saved; a retry resumes.
  assert.equal((await syncCallNotes({ fetchPage, path: statePath })).status, 'no_folder');
  const offPath = join(work, 'off.json');
  pages = { '': new CallNotesError('call_notes_access_off') };
  await assert.rejects(syncCallNotes({ fetchPage, folder, path: offPath }), /call_notes_access_off/);
  assert.equal(readState(offPath).pending_folder, resolve(folder), 'a rejected first page keeps the folder pending');
  pages = {};
  assert.equal((await syncCallNotes({ fetchPage, path: offPath })).folder, resolve(folder), 'the retry without folder resumes it');
  pages = { '': ok([note(1), note(2)], 'p1', true), p1: new CallNotesError('call_notes_unavailable') };
  await assert.rejects(syncCallNotes({ fetchPage, folder, path: statePath }), /call_notes_unavailable/);
  let state = readState(statePath);
  assert.equal(state.folder, undefined, 'folder is not saved before a full sync worked');
  assert.equal(state.pending_folder, resolve(folder));
  assert.equal(state.cursor, 'p1');
  pages.p1 = ok([note(3)], 'p2');
  asked.length = 0;
  const first = await syncCallNotes({ fetchPage, folder, path: statePath });
  assert.deepEqual(asked, [{ cursor: 'p1', include_transcript: true, limit: 10 }], 'the retry resumes from the cursor');
  assert.equal(first.written, 1);
  assert.equal(first.calls_in_folder, 3);
  state = readState(statePath);
  assert.equal(state.folder, resolve(folder));
  assert.equal(state.pending_folder, undefined);
  assert.ok(!JSON.stringify(JSON.parse(readFileSync(statePath, 'utf8'))).includes('hvst_live_'), 'no credential in the sync state');

  // 2. Catch-up: unchanged left alone, changed rewritten, a title change renames an unedited file.
  pages.p2 = ok([note(1, { markdown: '# Call 1\n\nShip Friday.\n' }), note(2, { filename: '2026-12-12-renamed-cccc2.md' }), note(3)], 'p3');
  const second = await syncCallNotes({ fetchPage, path: statePath });
  assert.deepEqual([second.written, second.unchanged, second.conflicts], [2, 1, 0]);
  assert.match(readFileSync(file(note(1).filename), 'utf8'), /Ship Friday/);
  assert.ok(!existsSync(file(note(2).filename)) && existsSync(file('2026-12-12-renamed-cccc2.md')));

  // 3. An edited file is never overwritten, renamed or deleted: the update lands next to it.
  writeFileSync(file(note(1).filename), '# Call 1\n\nMy own notes.\n');
  pages.p3 = ok([note(1, { markdown: '# Call 1\n\nShip Monday.\n' })], 'p4');
  const third = await syncCallNotes({ fetchPage, path: statePath });
  assert.equal(third.conflicts, 1);
  assert.match(readFileSync(file(note(1).filename), 'utf8'), /My own notes/);
  assert.match(readFileSync(file('2026-12-11-call-1-cccc1.harvest-update.md'), 'utf8'), /Ship Monday/);
  pages.p4 = ok([note(1, { filename: '2026-12-11-retitled-cccc1.md', markdown: '# Call 1 v3\n' }), { id: id(3), deleted: true }], 'p5');
  const fourth = await syncCallNotes({ fetchPage, path: statePath });
  assert.ok(existsSync(file(note(1).filename)), 'edited file survives a rename');
  assert.ok(!existsSync(file('2026-12-11-call-1-cccc1.harvest-update.md')), 'our own conflict copy is cleaned up');
  assert.ok(existsSync(file('2026-12-11-retitled-cccc1.md')));
  assert.ok(!existsSync(file(note(3).filename)), 'an unedited note of a deleted call is removed');
  assert.equal(fourth.removed, 1);

  // 4. A user file with our name is not ours: never overwritten. A tombstone keeps an edited file.
  writeFileSync(file('2026-12-14-call-4-cccc4.md'), 'user file');
  writeFileSync(file('2026-12-12-renamed-cccc2.md'), 'edited');
  pages.p5 = ok([note(4), { id: id(2), deleted: true }], 'p6');
  const fifth = await syncCallNotes({ fetchPage, path: statePath });
  assert.equal(readFileSync(file('2026-12-14-call-4-cccc4.md'), 'utf8'), 'user file');
  assert.ok(existsSync(file('2026-12-14-call-4-cccc4.harvest-update.md')));
  assert.equal(readFileSync(file('2026-12-12-renamed-cccc2.md'), 'utf8'), 'edited');
  assert.equal(fifth.kept_edited, 1);

  // 5. Unsafe names and symlinks are refused; nothing outside the folder is touched; bad map entries are dropped.
  const outside = join(work, 'outside.md');
  writeFileSync(outside, 'outside');
  let linked = false;
  try { symlinkSync(outside, file('2026-12-15-call-5-cccc5.md')); linked = true; } catch { /* Windows without symlink rights */ }
  pages.p6 = ok([note(6, { filename: '../../evil-cccc6.md' }), note(7, { filename: '2026-12-17-a b-cccc7.md' }),
    ...(linked ? [note(5)] : [])], 'p7');
  const sixth = await syncCallNotes({ fetchPage, path: statePath });
  assert.equal(sixth.skipped, linked ? 3 : 2);
  assert.equal(readFileSync(outside, 'utf8'), 'outside');
  assert.ok(!existsSync(join(work, 'evil-cccc6.md')));
  const raw = JSON.parse(readFileSync(statePath, 'utf8'));
  raw.files[id(8)] = { file: '../../outside.md', sha: '' };
  writeFileSync(statePath, JSON.stringify(raw));
  assert.equal(readState(statePath).files[id(8)], undefined);
  assert.ok(readdirSync(folder).every((name) => !name.endsWith('.tmp')));

  // 6. Through the bridge: unlisted until the server offers get_call_notes, then listed after a connect.
  const bridgeHome = join(work, 'bridge');
  mkdirSync(bridgeHome);
  const calls = [];
  let offerNotes = true;
  let notesReply = () => ok([note(9)], 'b1');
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
    } else if (message.method === 'tools/list') {
      reply({ tools: [{ name: 'get_join_status', inputSchema: { type: 'object' } },
        ...(offerNotes ? [{ name: 'get_call_notes', inputSchema: { type: 'object' } }] : [])] });
    } else if (message.method === 'tools/call') {
      calls.push(message.params);
      if (message.params.name === 'get_call_notes') reply({ content: [{ type: 'text', text: JSON.stringify(notesReply()) }] });
      else reply({ content: [{ type: 'text', text: '{"status":"idle"}' }] });
    } else res.writeHead(202).end();
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const startBridge = async () => {
    const client = new Client({ name: 'notes-check', version: '1' });
    let changed = 0;
    client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed += 1; });
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [resolve(import.meta.dirname, 'channel-bridge.bundle.mjs'), '--url', `http://127.0.0.1:${server.address().port}/mcp`],
      env: { ...process.env, HARVEST_TOKEN: token, HARVEST_CONFIG_PATH: join(bridgeHome, 'config.json') },
      stderr: 'pipe',
    }));
    return { client, changed: () => changed };
  };
  const names = async (client) => (await client.listTools()).tools.map((tool) => tool.name);
  try {
    let bridge = await startBridge();
    assert.ok(!(await names(bridge.client)).includes('sync_call_notes'), 'not listed before Harvest offers it');
    await bridge.client.callTool({ name: 'get_join_status', arguments: {} });
    for (let waited = 0; bridge.changed() === 0 && waited < 5_000; waited += 50) await new Promise((done) => setTimeout(done, 50));
    assert.equal(bridge.changed(), 1, 'tools/list_changed after the server turned out to offer it');
    assert.ok((await names(bridge.client)).includes('sync_call_notes'));
    const bridgeFolder = join(work, 'bridge-calls');
    const synced = await bridge.client.callTool({ name: 'sync_call_notes', arguments: { folder: bridgeFolder } });
    assert.equal(JSON.parse(synced.content[0].text).written, 1);
    assert.deepEqual(calls.at(-1), { name: 'get_call_notes', arguments: { include_transcript: true, limit: 10 } });
    assert.equal(readFileSync(join(bridgeFolder, note(9).filename), 'utf8'), note(9).markdown);
    assert.ok(!readFileSync(join(bridgeHome, 'call-notes.json'), 'utf8').includes(token));

    notesReply = () => ({ status: 'rejected', reason: 'call_notes_access_off' });
    const refused = await bridge.client.callTool({ name: 'sync_call_notes', arguments: {} });
    assert.equal(refused.isError, true);
    assert.match(JSON.parse(refused.content[0].text).hint, /set_call_notes_access/);
    await bridge.client.close();

    // Server without the feature: the next connect unlists it again.
    offerNotes = false;
    bridge = await startBridge();
    assert.ok((await names(bridge.client)).includes('sync_call_notes'), 'cached from the last connect');
    await bridge.client.callTool({ name: 'get_join_status', arguments: {} });
    for (let waited = 0; bridge.changed() === 0 && waited < 5_000; waited += 50) await new Promise((done) => setTimeout(done, 50));
    assert.ok(!(await names(bridge.client)).includes('sync_call_notes'));
    await bridge.client.close();
  } finally {
    server.close();
  }
  console.log('call notes sync: ok');
} finally {
  rmSync(work, { recursive: true, force: true });
}
