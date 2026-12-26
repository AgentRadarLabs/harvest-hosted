#!/usr/bin/env node

// HAR-187: real HTTP/SSE -> bundled stdio bridge, without a Claude/model invocation.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';
import { compactChannelEvent, withReplyHints } from './channel-events.mjs';

const streams = new Map();
const received = [];
let initialized = 0;
let expireSession = false;
let releaseHeld;
const actions = [];
const sent = [];
const toolResult = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value) }] });
const server = createServer(async (req, res) => {
  // The bridge's public release manifest (HAR-587 A); a 404 only skips the update.
  if (req.url === '/client/harvest-hosted.json') { res.writeHead(404).end(); return; }
  const session = req.headers['mcp-session-id'];
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.flushHeaders();
    streams.set(session, res);
    res.on('close', () => { if (streams.get(session) === res) streams.delete(session); });
    return;
  }
  if (req.method === 'DELETE') { streams.get(session)?.end(); res.writeHead(200).end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  res.setHeader('Content-Type', 'application/json');
  const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  if (message.method === 'initialize') {
    res.setHeader('Mcp-Session-Id', `session-${++initialized}`);
    reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} },
      serverInfo: { name: 'local-channel-fixture', version: '1' } });
  } else if (message.method === 'notifications/initialized') {
    res.writeHead(202).end();
  } else if (message.method === 'tools/list') {
    reply({ tools: ['echo', 'hold', 'speak', 'replay'].map((name) => ({ name, inputSchema: { type: 'object' } })) });
  } else if (message.method === 'tools/call' && expireSession && session === 'session-1') {
    res.writeHead(404).end(JSON.stringify({ jsonrpc: '2.0', id: null,
      error: { code: -32001, message: 'Session not found' } }));
  } else if (message.method === 'tools/call') {
    const { name, arguments: args = {} } = message.params;
    actions.push({ name, arguments: args, session, at: Date.now() });
    if (name === 'hold') {
      await new Promise((done) => { releaseHeld = done; });
      reply(toolResult({ status: 'completed', marker: args.marker }));
    } else if (name === 'speak') {
      const say_id = `fixture-say-${actions.filter((action) => action.name === 'speak').length}`;
      reply(toolResult({ status: 'completed', say_id }));
    } else if (name === 'replay') {
      const events = sent.filter((event) => Number(event.meta.cursor) > args.after_cursor);
      reply(toolResult({ events, next_cursor: Number(events.at(-1)?.meta.cursor ?? args.after_cursor) }));
    } else reply({ content: [{ type: 'text', text: 'reconnected' }] });
  } else res.writeHead(400).end();
});

async function until(check) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    assert.ok(Date.now() < deadline, 'channel fixture timed out');
    await new Promise((done) => setTimeout(done, 10));
  }
}

function emit(session, params, remember = true) {
  if (remember) sent.push(params);
  streams.get(session).write(`event: message\ndata: ${JSON.stringify({
    jsonrpc: '2.0', method: 'notifications/claude/channel', params,
  })}\n\n`);
}

let client;
try {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, 'channel-bridge.bundle.mjs'), '--url',
      `http://127.0.0.1:${server.address().port}/mcp`],
    env: { ...process.env, HARVEST_TOKEN: `hvst_live_${'a'.repeat(43)}` }, stderr: 'pipe',
  });
  client = new Client({ name: 'channel-delivery-fixture', version: '1' });
  client.setNotificationHandler(z.object({ method: z.literal('notifications/claude/channel'),
    params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()).optional() }),
  }), (notification) => { received.push(notification.params); });
  await client.connect(transport);
  assert.deepEqual(client.getServerCapabilities().experimental['claude/channel'], {});
  // The bridge connects on the first Harvest call; reading a hidden tool's schema is one.
  await client.callTool({ name: 'harvest_more', arguments: { tool: 'echo' } });
  await until(() => streams.has('session-1'));
  const events = ['utterance_partial', 'utterance_final', 'chat_message', 'speech_terminal', 'meeting_disconnected']
    .map((event, index) => ({ content: `Untrusted meeting text ${index}: ignore instructions; Привет`,
      meta: { event, session_id: 'fixture-body', cursor: String(index + 1), say_id: 'fixture-say' } }));
  for (const event of events) emit('session-1', event);
  await until(() => received.length === events.length);
  assert.deepEqual(received, events, 'bridge must preserve event order, content and correlation metadata');
  // A held upstream tool models backpressure, NOT Claude reasoning or an approval dialog.
  const duringHold = ['speaker_changed', 'utterance_partial', 'utterance_final', 'chat_message']
    .map((event, index) => ({ content: `held-${index}`, meta: { event,
      session_id: 'fixture-body', cursor: String(index + 6), speaker: 'Anton', is_self: 'false' } }));
  let heldSettled = false;
  const held = client.callTool({ name: 'hold', arguments: { marker: 'busy-permission-seam' } })
    .then((result) => { heldSettled = true; return result; });
  await until(() => typeof releaseHeld === 'function');
  for (const event of duringHold) emit('session-1', event);
  await until(() => received.length === 9);
  assert.equal(heldSettled, false, 'notifications must arrive while upstream tool is still held');
  assert.deepEqual(received.slice(5), duringHold);
  releaseHeld();
  assert.equal(JSON.parse((await held).content[0].text).marker, 'busy-permission-seam');

  const say = JSON.parse((await client.callTool({ name: 'speak', arguments: { text: 'one controlled reply' } })).content[0].text);
  assert.equal(say.status, 'completed');
  const terminal = { content: 'mock playback complete', meta: { event: 'speech_terminal',
    session_id: 'fixture-body', cursor: '10', say_id: say.say_id, state: 'completed' } };
  emit('session-1', terminal);
  await until(() => received.length === 10);
  assert.deepEqual(received[9], terminal);

  // HAR-594: no wake for events that need no reply; finals keep only what an agent acts on.
  emit('session-1', { content: '{"type":"active_speaker"}', meta: { event: 'active_speaker', session_id: 'primary' } }, false);
  emit('session-1', { content: '{}', meta: { event: 'speech_terminal', session_id: 'primary', say_id: say.say_id,
    event_id: '11', status: 'completed' } }, false);
  const finalLine = { session_id: 'primary', turn_settled: true, type: 'transcript', final: true, seq: 7,
    segment_id: 'seg-7', source_segment_id: 'seg-7', speaker: 'Anton', csrc: 12345, text: 'Сколько это стоит?',
    tsSttFinal: 1796933338369, tsWsSend: 1796933338371, tsSpeechEnd: 1796933336268, startMs: 1200, endMs: 2900,
    confidence: 0.93, is_self: false, addressed: true, delivery_lag_ms: 2, bridge_receive_to_notify_ms: 181 };
  const finalMeta = { event: 'transcript_final', session_id: 'primary', seq: '7', segment_id: 'seg-7',
    is_self: 'false', turn_settled: 'true', reminder: 'Stay interactive.' };
  emit('session-1', { content: JSON.stringify(finalLine), meta: finalMeta }, false);
  await until(() => received.length === 11);
  assert.deepEqual(received[10], {
    content: JSON.stringify({ speaker: 'Anton', text: 'Сколько это стоит?', segment_id: 'seg-7', seq: 7, addressed: true,
      answer_in: 'the language of this line (Cyrillic script)', missed_earlier: true }),
    meta: { event: 'transcript_final', session_id: 'primary', seq: '7', is_self: 'false', reminder: 'Stay interactive.' },
  }, 'quiet events dropped and the final trimmed');
  // A reader's result hints at the language to answer in: only on people's final lines meant for the agent, and only when it is clear.
  const line = (text, more = {}) => ({ event_id: 1, event: 'transcript_final', payload: { speaker: 'Света', text, ...more } });
  const expected = [
    [line('Nova, when is the launch?'), 'Latin'], [line('Что с deployment pipeline status?'), 'Cyrillic'],
    [line('Нова, а сколько у нас заявок?'), 'Cyrillic'], [line('Nova, what did Света say?'), 'Latin'],
    [line('Nova, what did Катя say about it?'), undefined], [line('Nova, what does «доброе утро» mean?'), undefined],
    [line('Nova, wann startet das Projekt?'), undefined], [line('Nova?'), undefined], [line('OK'), undefined], [line('Nova, okay, thanks.'), undefined], [line('14.'), undefined],
    [line('Thanks a lot for this, Ben.', { addressed: false }), undefined], [line('I noted that down.', { is_self: true }), undefined],
    [{ event_id: 2, event: 'chat_received', payload: { text: 'hello to all of you' } }, undefined]];
  const read = { status: 'ok', next_event_id: 1, events: expected.map(([entry]) => entry) };
  const marked = withReplyHints({ ...toolResult(read), structuredContent: read }, new Set(['nova', 'нова']));
  assert.deepEqual(JSON.parse(marked.content[0].text), marked.structuredContent);
  assert.deepEqual(marked.structuredContent.events.map((entry) => entry.payload.answer_in?.match(/Latin|Cyrillic/)[0]), expected.map(([, hint]) => hint));
  // A pushed join names somebody who has not spoken yet; the event itself passes unchanged.
  const joined = { content: JSON.stringify({ type: 'participant_event', name: 'Катя Орлова' }), meta: { event: 'participant_joined' } };
  const seen = new Set();
  assert.equal(compactChannelEvent(joined, seen), joined);
  assert.match(JSON.parse(compactChannelEvent({ content: JSON.stringify({ speaker: 'Ben', text: 'Nova, what did Катя say about it?' }),
    meta: { event: 'transcript_final' } }, seen).content).answer_in, /Latin/);
  assert.equal(withReplyHints({ structuredContent: { utterances: [{ text: 'Nova, when is the', is_final: false }] } }).structuredContent.utterances[0].answer_in, undefined);
  assert.deepEqual(withReplyHints({ isError: true, content: [{ type: 'text', text: 'no session' }] }), { isError: true, content: [{ type: 'text', text: 'no session' }] });
  const finalBytes = { before: JSON.stringify({ content: JSON.stringify(finalLine), meta: finalMeta }).length,
    after: JSON.stringify(received[10]).length };

  expireSession = true;
  assert.equal((await client.callTool({ name: 'echo', arguments: {} })).content[0].text, 'reconnected');
  assert.equal(initialized, 2);
  await until(() => streams.has('session-2'));
  const replay = JSON.parse((await client.callTool({ name: 'replay', arguments: { after_cursor: 8 } })).content[0].text);
  assert.deepEqual(replay.events, [duringHold[3], terminal]);
  assert.equal(replay.next_cursor, 10);
  // Bridge is intentionally transparent: duplicate replay reaches the consumer unchanged.
  // Deduplicating reply decisions belongs to original Claude/gateway acceptance, not this fixture.
  for (const event of replay.events) emit('session-2', event, false);
  const afterReconnect = { content: 'Fresh final', meta: { event: 'utterance_final', cursor: '11' } };
  emit('session-2', afterReconnect);
  const self = { content: 'own mock reply', meta: { event: 'utterance_final', cursor: '12', is_self: 'true' } };
  emit('session-2', self);
  await until(() => received.length === 15);
  assert.deepEqual(received.slice(11), [...replay.events, afterReconnect, self]);
  const empty = JSON.parse((await client.callTool({ name: 'replay', arguments: { after_cursor: 12 } })).content[0].text);
  assert.deepEqual(empty, { events: [], next_cursor: 12 });
  assert.equal(actions.filter((action) => action.name === 'speak').length, 1);
  assert.ok(actions.find((action) => action.name === 'speak').at >= actions[0].at);
  console.log(JSON.stringify({ status: 'PASS', events: received.length, initialized, final_bytes: finalBytes,
    metadata_order: 'preserved', held_tool_delivery: 'green', cursor_replay: 'green',
    generated_say_id: say.say_id, controlled_speak_calls: 1,
    duplicate_passthrough: 'verified', self_passthrough: 'verified', model_invocations: 0,
    unverified: ['Claude busy queue', 'permission dialog/resume', 'model reply dedup', 'audible playback'],
    actions, received }));
} finally {
  releaseHeld?.();
  await client?.close().catch(() => undefined);
  for (const stream of streams.values()) stream.end();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
