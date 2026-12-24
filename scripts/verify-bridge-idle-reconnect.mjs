#!/usr/bin/env node

// An idle bridge must hear events again by itself after the gateway drops its session: no tool call, no tight loop.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createServer } from 'node:http';
import { resolve } from 'node:path';

const bridgePath = resolve(import.meta.dirname, 'channel-bridge.bundle.mjs');
const until = async (check, what, ms = 25_000) => {
  const deadline = Date.now() + ms;
  while (!check()) {
    assert.ok(Date.now() < deadline, `timed out: ${what}`);
    await new Promise((done) => setTimeout(done, 20));
  }
};
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));

/** A gateway whose sessions can be dropped, as a deploy does. `refuse` is the status initialize gets; `streamsDown` refuses every stream. */
async function startGateway() {
  const gateway = { sessions: new Map(), attempts: [], gets: [], opened: 0, refuse: 0, streamsDown: false };
  const server = createServer(async (req, res) => {
    const session = req.headers['mcp-session-id'];
    if (req.method === 'GET' && req.url === '/mcp') {
      gateway.gets.push({ session, at: Date.now() });
      if (gateway.streamsDown) { res.writeHead(503).end(); return; }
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

/** A bridge that made one tool call and is idle since, with its event stream open. */
async function idleBridge(gateway) {
  const child = spawn(process.execPath, [bridgePath, '--url', gateway.url], {
    env: { ...process.env, HARVEST_TOKEN: `hvst_live_${'a'.repeat(43)}` }, stdio: ['pipe', 'pipe', 'ignore'] });
  const bridge = { child, output: '' };
  child.stdout.on('data', (chunk) => { bridge.output += chunk; });
  const send = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  send({ id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'idle-check', version: '1' } } });
  await until(() => bridge.output.includes('"id":1'), 'bridge initialize');
  send({ method: 'notifications/initialized' });
  send({ id: 2, method: 'tools/call', params: { name: 'list_sessions', arguments: {} } });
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
    gateway.streamsDown = true;
    gateway.gets.length = 0;
    gateway.sessions.get('session-1').end();
    gateway.sessions.set('session-1', null);
    await until(() => gateway.gets.length === 4, 'stream retries');
    for (let i = 1; i < 4; i += 1) {
      assert.ok(gateway.gets[i].at - gateway.gets[i - 1].at >= 900, 'stream retries wait');
    }
    gateway.streamsDown = false;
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

await Promise.all([idleRecovers(), refusedKeyStops()]);
console.log('PASS bridge_idle_reconnect=green outage=same_session deploy=new_session refused_key=stops client_gone=exits');
