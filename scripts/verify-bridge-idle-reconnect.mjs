#!/usr/bin/env node

// An idle bridge must hear events again by itself after the gateway drops its session: no tool call, no tight loop.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const bridgePath = resolve(import.meta.dirname, 'channel-bridge.bundle.mjs');
const until = async (check, what, ms = 25_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A gateway whose sessions can be dropped, as a deploy does. `refuse` is the status initialize gets; `streamStatus` the one a stream gets. */
async function startGateway() {
  const gateway = { sessions: new Map(), attempts: [], gets: [], opened: 0, refuse: 0, streamStatus: 0 };
  const server = createServer(async (req, res) => {
    const session = req.headers['mcp-session-id'];
    if (req.method === 'GET' && req.url === '/mcp') {
      gateway.gets.push({ session, at: Date.now() });
      if (gateway.streamStatus) { res.writeHead(gateway.streamStatus).end(); return; }
      if (!gateway.sessions.has(session)) { res.writeHead(404).end(); return; }
      res.writeHead(200, { 'Content-Type': 'text/event-stream' }).flushHeaders();
      gateway.sessions.set(session, res);
      return;
    }
    if (req.method !== 'POST') { res.writeHead(req.method === 'DELETE' ? 200 : 404).end(); return; }
    let text = '';
    for await (const chunk of req) text += chunk;
    const message = JSON.parse(text);
    if (message.method === 'initialize') {
      gateway.attempts.push(Date.now());
      if (gateway.refuse) { res.writeHead(gateway.refuse).end(); return; }
      gateway.opened += 1;
      gateway.sessions.set(`session-${gateway.opened}`, null);
      res.setHeader('Mcp-Session-Id', `session-${gateway.opened}`);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: {
        protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'fake', version: '1' },
      } }));
    } else if (message.method === 'notifications/initialized') {
      res.writeHead(202).end();
    } else {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: 'ok' }] } }));
    }
  });
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  gateway.cutStreams = () => { for (const stream of gateway.sessions.values()) stream?.end(); };
  gateway.dropSessions = () => { gateway.cutStreams(); gateway.sessions.clear(); };
  gateway.push = (session, content) => gateway.sessions.get(session).write(`event: message\ndata: ${JSON.stringify({
    jsonrpc: '2.0', method: 'notifications/claude/channel', params: { content, meta: { event: 'brain_job' } } })}\n\n`);
  gateway.url = `http://127.0.0.1:${server.address().port}/mcp`;
  gateway.close = () => { server.closeAllConnections(); return new Promise((done) => server.close(done)); };
  return gateway;
}

/** A bridge after the client's initialize, as Claude Code starts it. `pidFile` is the Harvest launcher's; `nested` starts
 *  the bridge from another process, as a `claude -p` inside the launched session does. */
async function startBridge(gateway, { pidFile = '', nested = false } = {}) {
  const command = [bridgePath, '--url', gateway.url];
  const child = spawn(process.execPath, nested ? ['-e',
    `require('child_process').spawn(process.execPath, ${JSON.stringify(command)}, { stdio: 'inherit' })`] : command, {
    env: { ...process.env, HARVEST_TOKEN: `hvst_live_${'a'.repeat(43)}`, HARVEST_CHANNEL_SESSION: pidFile }, stdio: ['pipe', 'pipe', 'ignore'] });
  const bridge = { child, output: '' };
  child.stdout.on('data', (chunk) => { bridge.output += chunk; });
  bridge.send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  bridge.send({ id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'idle-check', version: '1' } } });
  await until(() => bridge.output.includes('"id":1'), 'bridge initialize');
  bridge.send({ method: 'notifications/initialized' });
  return bridge;
}

/** A bridge that made one tool call and is idle since, with its event stream open. */
async function idleBridge(gateway) {
  const bridge = await startBridge(gateway);
  bridge.send({ id: 2, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } });
  await until(() => bridge.output.includes('"id":2'), 'first tool call');
  await until(() => gateway.sessions.get('session-1'), 'first event stream');
  return bridge;
}

async function idleRecovers() {
  const gateway = await startGateway();
  let bridge;
  try {
    bridge = await idleBridge(gateway);

    // An outage that the SDK alone gives up on (more than two tries) keeps the session: it may hold a meeting.
    gateway.streamStatus = 503;
    gateway.gets.length = 0;
    gateway.sessions.get('session-1').end();
    gateway.sessions.set('session-1', null);
    await until(() => gateway.gets.length === 4, 'stream retries');
    for (let i = 1; i < 4; i += 1) {
      assert.ok(gateway.gets[i].at - gateway.gets[i - 1].at >= 900, 'stream retries wait');
    }
    gateway.streamStatus = 0;
    await until(() => gateway.sessions.get('session-1'), 'stream back on the same session');
    assert.equal(gateway.opened, 1, 'an outage does not open a new session');

    // A deploy drops the session, and the new gateway refuses the first two tries.
    gateway.attempts.length = 0;
    gateway.refuse = 503;
    gateway.dropSessions();
    await until(() => gateway.attempts.length === 2, 'two refused reconnects');
    gateway.refuse = 0;
    await until(() => gateway.sessions.get('session-2'), 'new session with an event stream');
    assert.equal(gateway.attempts.length, 3);
    assert.ok(gateway.attempts[1] - gateway.attempts[0] >= 1_900, 'second wait is 2-4 s');
    assert.ok(gateway.attempts[2] - gateway.attempts[1] >= 3_900, 'third wait is 4-8 s');
    gateway.push('session-2', 'pushed after the deploy');
    await until(() => bridge.output.includes('pushed after the deploy'), 'pushed event');

    // The client quits: the bridge ends too, and does not stay behind as a connected agent.
    bridge.child.stdin.end();
    await until(() => bridge.child.exitCode !== null, 'exit when the client is gone', 7_000);
  } finally {
    bridge?.child.kill();
    await gateway.close();
  }
}

async function refusedKeyStops() {
  const gateway = await startGateway();
  let bridge;
  try {
    bridge = await idleBridge(gateway);
    gateway.attempts.length = 0;
    gateway.refuse = 401;
    gateway.dropSessions();
    await until(() => gateway.attempts.length === 1, 'reconnect with a refused key');
    await sleep(5_000); // the next wait would be 2-4 s
    assert.equal(gateway.attempts.length, 1, 'a refused key is not retried');
  } finally {
    bridge?.child.kill();
    await gateway.close();
  }
}

/** Without any tool call: the launcher's session hears events, also when the gateway is down at first; others stay off. */
async function launchedConnectsAtStart() {
  const gateway = await startGateway();
  const other = await startGateway();
  const bridges = [];
  const directory = mkdtempSync(join(tmpdir(), 'harvest-pid-'));
  const pidFile = join(directory, 'claude.pid');
  writeFileSync(pidFile, String(process.pid)); // this check stands in for Claude
  try {
    // A nested Claude inherits the variable. It may also start first, from a SessionStart hook.
    bridges.push(await startBridge(other, { pidFile, nested: true }), await startBridge(other));
    gateway.refuse = 503;
    const launched = await startBridge(gateway, { pidFile });
    bridges.push(launched);
    await until(() => gateway.attempts.length === 2, 'startup connect is retried');
    assert.ok(gateway.attempts[1] - gateway.attempts[0] >= 900, 'the retry waits');
    // The SDK never retries a first stream that is refused, so a 409 here used to leave the bridge deaf.
    gateway.streamStatus = 409;
    gateway.refuse = 0;
    await until(() => gateway.gets.length === 3, 'stream retries after 409');
    for (let i = 1; i < 3; i += 1) assert.ok(gateway.gets[i].at - gateway.gets[i - 1].at >= 900, '409 retries wait');
    gateway.streamStatus = 0;
    await until(() => gateway.sessions.get('session-1'), 'event stream without a tool call');
    assert.equal(gateway.opened, 1, 'a 409 keeps the session');
    gateway.push('session-1', 'pushed before any call');
    await until(() => launched.output.includes('pushed before any call'), 'pushed event');
    assert.equal(other.attempts.length, 0, 'neither a session without channels nor a nested one connects by itself');
    // The same Claude restarts its bridge (/mcp reconnect).
    bridges.push(await startBridge(other, { pidFile }));
    await until(() => other.sessions.get('session-1'), 'restarted bridge connects by itself');
  } finally {
    for (const { child } of bridges) { child.stdin.end(); child.kill(); }
    rmSync(directory, { recursive: true, force: true });
    await Promise.all([gateway.close(), other.close()]);
  }
}

await Promise.all([idleRecovers(), refusedKeyStops(), launchedConnectsAtStart()]);
console.log('PASS bridge_idle_reconnect=green launcher_start=online nested=offline outage=same_session conflict=retried deploy=new_session refused_key=stops client_gone=exits');
