#!/usr/bin/env node

// What the bridge adds to a line the agent is to answer: missed_earlier while a part of the call is not in what the agent
// has, and answer_in, which ignores the names of this meeting only. Real HTTP/SSE -> bundled stdio bridge, no model.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';

const streams = [];
const answers = {};
let sessions = 0;
let expireSession = false;
const server = createServer(async (req, res) => {
  if (req.url === '/client/harvest-hosted.json') { res.writeHead(404).end(); return; }
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.flushHeaders();
    streams.push(res);
    return;
  }
  if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  res.setHeader('Content-Type', 'application/json');
  const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  if (message.method === 'initialize') {
    sessions += 1;
    res.setHeader('Mcp-Session-Id', `session-${sessions}`);
    reply({ protocolVersion: '2025-06-18', capabilities: { tools: {}, logging: {} }, serverInfo: { name: 'reply-hints-fixture', version: '1' } });
  } else if (message.method === 'notifications/initialized') {
    res.writeHead(202).end();
  } else if (expireSession) {
    expireSession = false;
    res.writeHead(404).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32001, message: 'Session not found' } }));
  } else if (message.method === 'tools/call') {
    reply({ content: [{ type: 'text', text: JSON.stringify(answers[message.params.name] ?? {}) }] });
  } else res.writeHead(400).end();
});

const received = [];
async function until(check, what) {
  const deadline = Date.now() + 8000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}
const send = (method, params) => streams.at(-1).write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method, params })}\n\n`);
let seq = 0;
async function pushed(text, more = {}) {
  const before = received.length;
  seq += 1;
  send('notifications/claude/channel', { content: JSON.stringify({ speaker: 'Dana', text, seq, addressed: true, ...more }),
    meta: { event: 'transcript_final', session_id: 'primary', seq: String(seq), is_self: 'false' } });
  await until(() => received.length > before, `push of "${text}"`);
  return JSON.parse(received.at(-1).content);
}

let client;
try {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  client = new Client({ name: 'reply-hints-fixture', version: '1' });
  client.setNotificationHandler(z.object({ method: z.literal('notifications/claude/channel'),
    params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()).optional() }) }), ({ params }) => { received.push(params); });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, 'channel-bridge.bundle.mjs'), '--url', `http://127.0.0.1:${server.address().port}/mcp`, '--reader-grace-ms', '0'],
    env: { ...process.env, HARVEST_TOKEN: `hvst_live_${'a'.repeat(43)}` }, stderr: 'pipe',
  }));
  const call = async (name, args = {}) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
  const missed = async () => (await pushed('What did Ben say?')).missed_earlier === true;
  const lines = (count) => ({ status: 'ok', utterances: Array.from({ length: count }, (_, i) => ({ seq: i + 1, speaker: 'Ben', text: 'Fine.' })) });
  const url = 'https://meet.google.com/abc-defg-hij';

  // Attached to a running call: missed until the recent lines were read; a full default page may not be all of them.
  answers.join_meeting = { status: 'already_exists' };
  await call('join_meeting', { url });
  await until(() => streams.length === 1, 'SSE stream');
  assert.equal(await missed(), true, 'the body was in the call before this join');
  const older = async () => { const line = await pushed('What did Ben say?'); return /ASK/.test(line.older_lines_unread) && line.missed_earlier === undefined; };
  answers.get_recent_context = lines(12);
  await call('get_recent_context');
  assert.equal(await missed(), true, 'there may be more than 12 lines');
  await call('get_recent_context', { since_seq: 3, limit: 50 });
  assert.equal(await missed(), true, 'only the lines after a cursor');
  // A long call: 50 full lines are all that can be read, but older ones may exist, so a weaker mark stays.
  answers.get_recent_context = lines(50);
  await call('get_recent_context', { limit: 50 });
  assert.equal(await older(), true, 'the call may have lines older than the 50');
  await call('join_meeting', { url });
  assert.equal(await older(), true, 'joining the same call again finds no older lines');
  assert.deepEqual(await call('context_compacted'), {});
  assert.equal(await missed(), true, 'a new loss needs a new read');
  answers.get_recent_context = lines(49);
  await call('get_recent_context', { limit: 50 });
  assert.deepEqual([await missed(), await older()], [false, false], 'everything Harvest has was read');
  await call('join_meeting', { url });
  assert.equal(await missed(), false, 'joining the same call again loses nothing');

  // Compaction, through the tool the PostCompact hook calls.
  assert.deepEqual(await call('context_compacted'), {});
  assert.equal(await missed(), true, 'the conversation was compacted');
  answers.get_recent_context = lines(3);
  await call('get_recent_context');
  assert.equal(await missed(), false, 'a page that is not full is all there is');

  // Lost events: the reader's cursor, the gateway's notice after a dropped stream, a session that is gone.
  const event = { event_id: 90, event: 'transcript_final', payload: { speaker: 'Dana', text: 'What did Ben say?', addressed: true } };
  answers.replay_meeting_events = { status: 'ok', cursor_expired: true, events: [event, { ...event, payload: { ...event.payload, addressed: false } }] };
  const read = await call('replay_meeting_events', { after_event_id: 4 });
  assert.deepEqual(read.events.map((entry) => entry.payload.missed_earlier), [true, undefined], 'only a line to answer is marked');
  await call('get_recent_context');
  answers.replay_meeting_events = { status: 'ok', events: [event] };
  assert.equal((await call('replay_meeting_events', { after_event_id: 89 })).events[0].payload.missed_earlier, undefined);
  answers.next_utterance = { status: 'cursor_expired', cursor: 9 };
  await call('next_utterance', { cursor: 1 });
  assert.equal(await missed(), true, 'next_utterance lost lines');
  await call('get_recent_context');
  send('notifications/message', { level: 'warning', logger: 'harvest', data: 'Missed 7 meeting events while disconnected; call replay_meeting_events to backfill.' });
  assert.equal(await missed(), true, 'the gateway says that events were lost');
  await call('get_recent_context');
  assert.equal(await missed(), false);
  expireSession = true;
  await call('speak', { text: 'Hi.' });
  await until(() => streams.length === 2, 'SSE stream of the new session');
  assert.equal(await missed(), true, 'the session was replaced');

  // A third language is answered in English; what only looks like one is not. The gateway is checked with the same lines.
  const known = JSON.parse(readFileSync(resolve(import.meta.dirname, 'spoken-languages.json'), 'utf8'));
  const NEITHER = /^English: Harvest speaks only English and Russian/;
  for (const text of known.unsupported) assert.match((await pushed(text)).answer_in, NEITHER, text);
  for (const text of known.supported_or_unsure) assert.doesNotMatch((await pushed(text)).answer_in ?? '', NEITHER, text);
  // The hint names English or Russian, never "the language of this line": an unsure line may be in a third one.
  for (const [text, hint] of [['Was ist das Budget für das Projekt?', 'English (Latin script, not Russian)'],
    ['Який у нас бюджет на цей квартал?', 'Russian (Cyrillic script)'], ['Привіт, можеш сказать, что по бюджету?', 'Russian (Cyrillic script)'],
    ['Как перевести «dónde está la reunión» на русский?', 'Russian (Cyrillic script)'],
    ['Бюджет на пілот сорок две тисячі доларів, а запуск в марте.', 'Russian (Cyrillic script)'],
    ['Did Oscar de la Renta sign the contract?', 'English (Latin script, not Russian)']]) {
    assert.equal((await pushed(text)).answer_in, hint, text);
  }
  assert.equal((await pushed('王小明, да?', { speaker: '王小明' })).answer_in, undefined, 'a name says nothing about the language');
  assert.equal((await pushed('سلام، بودجه پروژه چقدر است؟', { stop_only: true })).answer_in, undefined, 'Harvest answered this line itself');

  // A new meeting: a body this process started has heard what the agent has, and the old names are gone.
  assert.match((await pushed('Борис, what did they say?', { speaker: 'Борис' })).answer_in, /Latin/);
  await call('leave_meeting');
  answers.join_meeting = { status: 'accepted', operation_id: 'op-2' };
  await call('join_meeting', { url, async: true, identity: { name: 'Ассистент', addressAliases: ['Помощник'] } });
  assert.equal(await missed(), false, 'this process brought the body to the call');
  answers.get_recent_context = lines(50);
  await call('get_recent_context', { limit: 50 });
  assert.equal(await older(), false, 'a full page takes nothing from an agent that heard the whole call');
  assert.match((await pushed('Ассистент, what did they say?')).answer_in, /Latin/, 'the name given at the join');
  assert.match((await pushed('Помощник, what did they say?')).answer_in, /Latin/, 'an alias given at the join');
  assert.equal((await pushed('Борис, what did they say?')).answer_in, undefined, 'a name of the last meeting counts as a word again');
  console.log(`PASS reply_hints=green missed_signals=5 older_lines=green meeting_names=green lines=${received.length}`);
} finally {
  await client?.close().catch(() => undefined);
  for (const stream of streams) stream.end();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
