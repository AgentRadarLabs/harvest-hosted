#!/usr/bin/env node

// HAR-605: the Claude Code Stop hook calls the bridge's turn_ended; the bridge answers at once with the empty hook
// output and, in a meeting, tells Harvest the newest line it pushed. Real HTTP/SSE -> bundled stdio bridge, no model.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { z } from 'zod';

const GRACE_MS = 1_000;
const streams = new Map();
const calls = [];
let flagOn = true;
let refuseLeave = null;
let hold = false;
let holdReader = false;
let failReader = false;
let releaseReader = null;
const server = createServer(async (req, res) => {
  if (req.url === '/client/harvest-hosted.json') { res.writeHead(404).end(); return; }
  const session = req.headers['mcp-session-id'];
  if (req.method === 'GET') {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' });
    res.flushHeaders();
    streams.set(session, res);
    return;
  }
  if (req.method === 'DELETE') { res.writeHead(200).end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  res.setHeader('Content-Type', 'application/json');
  const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  if (message.method === 'initialize') {
    res.setHeader('Mcp-Session-Id', 'session-1');
    reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'turn-end-fixture', version: '1' } });
  } else if (message.method === 'notifications/initialized') {
    res.writeHead(202).end();
  } else if (message.method === 'tools/list') {
    reply({ tools: ['speak', 'turn_ended'].map((name) => ({ name, inputSchema: { type: 'object' } })) });
  } else if (message.method === 'tools/call') {
    if (message.params.name === 'replay_meeting_events' && holdReader) await new Promise((done) => { releaseReader = done; });
    if (message.params.name === 'replay_meeting_events' && failReader) {
      reply({ isError: true, content: [{ type: 'text', text: '{"reason":"no_active_session"}' }] });
      return;
    }
    if (message.params.name === 'leave_meeting' && refuseLeave) {
      reply({ isError: refuseLeave.status === 'failed', content: [{ type: 'text', text: JSON.stringify(refuseLeave) }] });
      return;
    }
    if (message.params.name === 'join_meeting') { reply({ content: [{ type: 'text', text: '{"status":"accepted","operation_id":"op-2"}' }] }); return; }
    if (message.params.name !== 'turn_ended') { reply({ content: [{ type: 'text', text: '{}' }] }); return; }
    calls.push({ ...message.params, at: Date.now() });
    if (hold) await new Promise((done) => setTimeout(done, 2_000));
    // Flag off: the gateway has no such tool.
    if (!flagOn) res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, error: { code: -32602, message: 'Tool turn_ended not found' } }));
    else reply({ content: [{ type: 'text', text: JSON.stringify({ status: 'completed', declined: true }) }] });
  } else res.writeHead(400).end();
});

async function until(check, what) {
  const deadline = Date.now() + 3000;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((done) => setTimeout(done, 10));
  }
}
const pause = (ms) => new Promise((done) => setTimeout(done, ms));

function emit(event, content = {}) {
  streams.get('session-1').write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/claude/channel',
    params: { content: JSON.stringify(content), meta: { event, session_id: 'primary' } } })}\n\n`);
}

function emitFinal(seq) {
  streams.get('session-1').write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/claude/channel',
    params: { content: JSON.stringify({ speaker: 'Anton', text: `line ${seq}`, seq }),
      meta: { event: 'transcript_final', session_id: 'primary', seq: String(seq), is_self: 'false' } } })}\n\n`);
}

let client;
try {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, 'channel-bridge.bundle.mjs'), '--url', `http://127.0.0.1:${server.address().port}/mcp`,
      '--reader-grace-ms', String(GRACE_MS)],
    env: { ...process.env, HARVEST_TOKEN: `hvst_live_${'a'.repeat(43)}` }, stderr: 'pipe',
  });
  client = new Client({ name: 'turn-end-fixture', version: '1' });
  let pushed = 0;
  client.setNotificationHandler(z.object({ method: z.literal('notifications/claude/channel'),
    params: z.object({ content: z.string(), meta: z.record(z.string(), z.string()).optional() }) }), () => { pushed += 1; });
  await client.connect(transport);

  const listed = (await client.listTools()).tools.filter((tool) => tool.name === 'turn_ended');
  assert.equal(listed.length, 1, 'turn_ended is listed once, the bridge copy');
  assert.match(listed[0].description, /calls this by itself/);

  const hook = async () => {
    const started = Date.now();
    const result = await client.callTool({ name: 'turn_ended', arguments: {} });
    return { result, ms: Date.now() - started };
  };
  const empty = [{ type: 'text', text: '{}' }];

  // Outside a meeting the hook costs one local round trip and sends nothing.
  let ended = await hook();
  assert.deepEqual(ended.result.content, empty);
  assert.ok(!ended.result.isError);
  await pause(200);
  assert.equal(calls.length, 0, 'no network call before any line was pushed');
  assert.equal(streams.size, 0, 'the hook does not connect the bridge');

  // The first meeting call connects the bridge.
  await client.callTool({ name: 'speak', arguments: {} });
  await until(() => streams.has('session-1'), 'SSE stream');

  // In a meeting: the answer does not wait for Harvest, and Harvest hears the newest pushed seq within 1 s.
  emitFinal(6);
  emitFinal(7);
  await until(() => pushed === 2, 'finals pushed');
  hold = true;
  const stoppedAt = Date.now();
  ended = await hook();
  assert.deepEqual(ended.result.content, empty);
  const heldMs = ended.ms;
  assert.ok(heldMs < 500, `hook answered in ${heldMs} ms while Harvest held the call`);
  await until(() => calls.length === 1, 'turn_ended forwarded');
  assert.ok(calls[0].at - stoppedAt < 1000, 'Harvest hears the turn end within 1 s');
  assert.deepEqual(calls[0].arguments, { seen_seq: 7, session_id: 'primary' });
  hold = false;

  // An agent that passes on an older line names it; its own seen_seq wins.
  await client.callTool({ name: 'turn_ended', arguments: { seen_seq: 6 } });
  await until(() => calls.length === 2, 'model turn_ended forwarded');
  assert.deepEqual(calls[1].arguments, { seen_seq: 6, session_id: 'primary' });

  // A native fork listens with the bounded reader through this same bridge: the main session gets no pushes and its
  // Stop hook ends nothing, while the fork's own turn_ended (with seen_seq) still goes out.
  holdReader = true;
  const reading = client.callTool({ name: 'replay_meeting_events', arguments: { wait_secs: 50, wake: 'addressed' } });
  await until(() => releaseReader, 'reader in flight');
  emitFinal(8);
  await pause(200);
  for (const event of ['participant_joined', 'chat_received', 'speech_terminal']) emit(event);
  emit('meeting_active', { type: 'meeting_lifecycle' });
  await pause(200);
  assert.equal(pushed, 2, 'no push of what the reader returns');
  // What the reader does not cover, or must not be missed, still reaches the main session.
  const uncovered = [['meeting_degraded', { type: 'meeting_health' }], ['meeting_recovered', { type: 'meeting_health' }],
    ['meeting_max_duration_warning', { type: 'meeting_duration_warning' }], ['brain_job'], ['brain_job_update'],
    ['client_delegation'], ['muted_reminder']];
  for (const [event, content] of uncovered) emit(event, content);
  await until(() => pushed === 2 + uncovered.length, 'uncovered events are pushed');
  pushed = 2;
  await hook();
  await pause(200);
  assert.equal(calls.length, 2, "the main session's Stop hook does not end the fork's turn");
  releaseReader();
  await reading;
  emitFinal(9);
  await pause(200);
  assert.equal(pushed, 2, 'no push between two reader calls');
  await client.callTool({ name: 'turn_ended', arguments: { seen_seq: 9 } });
  await until(() => calls.length === 3, "the fork's turn_ended forwarded");
  assert.deepEqual(calls[2].arguments, { seen_seq: 9, session_id: 'primary' });

  // The fork died: pushes come back after the grace. A reader call that fails does not hold them back again.
  await pause(GRACE_MS);
  holdReader = false;
  failReader = true;
  await client.callTool({ name: 'replay_meeting_events', arguments: { wait_secs: 50 } });
  failReader = false;
  emitFinal(9);
  await until(() => pushed === 3, 'pushes are back after a dead reader and a failed call');

  // A reader call of the old meeting that ends after the leave does not hold back pushes of the next meeting.
  holdReader = true;
  releaseReader = null;
  const late = client.callTool({ name: 'replay_meeting_events', arguments: { wait_secs: 50 } });
  await until(() => releaseReader, 'late reader in flight');
  await client.callTool({ name: 'leave_meeting', arguments: {} });
  releaseReader();
  await late;
  emitFinal(9);
  await until(() => pushed === 4, 'pushes after a late reader');
  pushed = 2;

  // The fork leaves; the next meeting in this session pushes again. A replay without wait_secs is no reader.
  holdReader = false;
  await client.callTool({ name: 'leave_meeting', arguments: {} });
  await client.callTool({ name: 'replay_meeting_events', arguments: { after_event_id: 1 } });
  emitFinal(10);
  await until(() => pushed === 3, 'pushes are back');

  // Flag off on the gateway: the call fails there, the hook still gets the empty output.
  flagOn = false;
  ended = await hook();
  assert.deepEqual(ended.result.content, empty);
  assert.ok(!ended.result.isError);
  await until(() => calls.length === 4, 'flag-off call reached the gateway');

  // A leave that Harvest refuses ends nothing: the bridge still tells it when a turn ends.
  refuseLeave = { status: 'rejected', reason: 'leave_asked_by_participant' };
  await client.callTool({ name: 'leave_meeting', arguments: {} });
  await hook();
  await until(() => calls.length === 5, 'turn_ended after a refused leave');
  // Nor does one that names an earlier call, or a wrong session.
  await client.callTool({ name: 'join_meeting', arguments: {} });
  for (const [answer, args] of [[{ status: 'failed', reason: 'call_already_over' }, { operation_id: 'op-1' }],
    [{ status: 'failed', reason: 'wrong_session' }, { session_id: 'other' }]]) {
    refuseLeave = answer;
    await client.callTool({ name: 'leave_meeting', arguments: args });
    const before = calls.length;
    emitFinal(9);
    await hook();
    await until(() => calls.length === before + 1, `turn_ended after ${answer.reason}`);
  }
  // These say that this client has no call any more.
  for (const [reason, args] of [['unknown_session: primary', {}], ['call_already_over', {}], ['call_already_over', { operation_id: 'op-2' }]]) {
    refuseLeave = null;
    await client.callTool({ name: 'join_meeting', arguments: {} });
    refuseLeave = { status: 'failed', reason };
    await client.callTool({ name: 'leave_meeting', arguments: args });
    const before = calls.length;
    await hook();
    await pause(200);
    assert.equal(calls.length, before, `no turn_ended after ${reason}`);
  }
  await client.callTool({ name: 'join_meeting', arguments: {} });
  const forwarded = calls.length;
  pushed = 3;

  // After the meeting ends nothing is forwarded again.
  streams.get('session-1').write(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/claude/channel',
    params: { content: '{}', meta: { event: 'meeting_disconnected', session_id: 'primary' } } })}\n\n`);
  await until(() => pushed === 4, 'disconnect pushed');
  await hook();
  await pause(200);
  assert.equal(calls.length, forwarded, 'no turn_ended after the meeting ended');
  console.log(JSON.stringify({ status: 'PASS', forwarded: calls.map((call) => call.arguments), hook_ms_while_held: heldMs,
    model_invocations: 0 }));
} finally {
  await client?.close().catch(() => undefined);
  for (const stream of streams.values()) stream.end();
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
