#!/usr/bin/env node

// A session start lists only the core meeting tools, answered without any request to Harvest. Every other tool
// still works by its old name, and through harvest_more for a model that only sees the listed ones.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { resolve } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const MAX_LISTED = 12;
const requests = [];
const calls = [];
let jobsOn = false;
let initialized;
const server = createServer(async (req, res) => {
  requests.push(`${req.method} ${req.url}`);
  if (req.url === '/client/harvest-hosted.json') { res.writeHead(404).end(); return; }
  if (req.method !== 'POST') { res.writeHead(req.method === 'DELETE' ? 200 : 405).end(); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  const message = JSON.parse(body);
  res.setHeader('Content-Type', 'application/json');
  const reply = (result) => res.end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
  if (message.method === 'initialize') {
    initialized = message.params;
    res.setHeader('Mcp-Session-Id', 'lean');
    reply({ protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'lean-fixture', version: '1' } });
  } else if (message.method === 'tools/list') {
    reply({ tools: [{ name: 'show_slide', description: 'Show slide N.', inputSchema: { type: 'object', properties: { slide: { type: 'integer' } } } },
      ...(jobsOn ? [{ name: 'update_job', description: 'Change a job.', inputSchema: { type: 'object', properties: { job_id: { type: 'string' } } } }] : [])] });
  } else if (message.method === 'tools/call') {
    calls.push(message.params);
    reply({ content: [{ type: 'text', text: `ran ${message.params.name}` }] });
  } else res.writeHead(202).end();
});

let client;
try {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  client = new Client({ name: 'lean-tools-check', version: '1' });
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: [resolve(import.meta.dirname, 'channel-bridge.bundle.mjs'), '--url', `http://127.0.0.1:${server.address().port}/mcp`],
    env: { ...process.env, HARVEST_TOKEN: `hvst_live_${'a'.repeat(43)}` },
    stderr: 'pipe',
  }));

  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.ok(names.length <= MAX_LISTED, `${names.length} tools listed: ${names.join(', ')}`);
  for (const name of ['join_meeting', 'speak', 'leave_meeting', 'harvest_more', 'turn_ended']) assert.ok(names.includes(name), name);
  const more = tools.find((tool) => tool.name === 'harvest_more').description;
  assert.match(more, /take_screenshot/);
  assert.match(more, /\bupdate_job\b/);
  // The snapshot always lists speak.job, so the text must say how to tell a server that ignores it.
  const speak = tools.find((tool) => tool.name === 'speak');
  assert.deepEqual(Object.keys(speak.inputSchema.properties.job.properties), ['id', 'state', 'eta_s']);
  assert.deepEqual(speak.inputSchema.properties.job.properties.state.enum, ['start', 'done']);
  assert.match(speak.description, /only if the tool update_job exists .*\{"tool":"update_job"\} finds it\) or done returns held_hand_raised; otherwise job is ignored and the result is an ordinary line/);
  const skill = readFileSync(resolve(import.meta.dirname, '..', 'skills', 'harvest', 'SKILL.md'), 'utf8').replace(/\s+/g, ' ');
  assert.match(skill, /only if `harvest_more` `\{"tool":"update_job"\}` finds the tool .* or a `done` line returns `held_hand_raised`\. Otherwise the result is an ordinary line/);
  assert.doesNotMatch(skill, /`speak` has no `job`/);
  assert.ok(client.getInstructions().length <= 200, 'server instructions stay short');
  assert.match(client.getInstructions(), /English or Russian only/);
  assert.match(speak.description, /Harvest speaks only English and Russian/);
  const { language, languages } = tools.find((tool) => tool.name === 'join_meeting').inputSchema.properties;
  for (const { description } of [language, languages]) {
    assert.match(description, /only English and Russian/);
    assert.doesNotMatch(description, /\bfa\b/);
  }
  assert.match(skill, /Harvest hears and speaks English and Russian only\./);
  assert.match(skill, /No other language is supported: if your user needs one, tell them first\./);
  await client.callTool({ name: 'turn_ended', arguments: {} });
  await new Promise((done) => setTimeout(done, 300));
  assert.deepEqual(requests, [], 'initialize, tools/list and the Stop hook never reach Harvest');

  // A hidden tool called by its old name still routes.
  const old = await client.callTool({ name: 'take_screenshot', arguments: { low_res: true } });
  assert.equal(old.content[0].text, 'ran take_screenshot');
  // Harvest still sees its own client, and hears which program runs it.
  assert.equal(initialized.clientInfo.name, 'harvest-hosted-bridge');
  assert.deepEqual(initialized.capabilities, { experimental: { 'harvest/host': { name: 'lean-tools-check' } } });
  // harvest_more without arguments reads the schema; with arguments it calls the tool.
  const described = await client.callTool({ name: 'harvest_more', arguments: { tool: 'show_slide' } });
  assert.deepEqual(described.structuredContent.inputSchema.properties, { slide: { type: 'integer' } });
  const shown = await client.callTool({ name: 'harvest_more', arguments: { tool: 'show_slide', arguments: { slide: 2 } } });
  assert.equal(shown.content[0].text, 'ran show_slide');
  // The skill's check for job support: update_job is found only on a server that offers it.
  const jobsOff = await client.callTool({ name: 'harvest_more', arguments: { tool: 'update_job' } });
  assert.equal(jobsOff.isError, true);
  assert.match(jobsOff.content[0].text, /No Harvest tool update_job/);
  jobsOn = true;
  const jobsFound = await client.callTool({ name: 'harvest_more', arguments: { tool: 'update_job' } });
  assert.equal(jobsFound.structuredContent.tool, 'update_job');
  // Local tools stay local through harvest_more.
  const closed = await client.callTool({ name: 'harvest_more', arguments: { tool: 'close_participant_page', arguments: {} } });
  assert.equal(closed.structuredContent.closed, false);
  assert.deepEqual(calls.map(({ name, arguments: args }) => [name, args]),
    [['take_screenshot', { low_res: true }], ['show_slide', { slide: 2 }]]);
  console.log(`PASS lean_tools=green listed=${names.length} startup_requests=0 old_names_route=green harvest_more=green`);
} finally {
  await client?.close().catch(() => undefined);
  server.closeAllConnections();
  await new Promise((done) => server.close(done));
}
