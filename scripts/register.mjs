#!/usr/bin/env node

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir, hostname } from 'node:os';
import { dirname, resolve } from 'node:path';

const DEFAULT_API_URL = 'https://tryharvest.ai';
const values = process.argv.slice(2);
const action = values.shift();

try {
  if (action === 'import-env') {
    console.log(JSON.stringify(importEnvironmentCredential(values)));
  } else if (action === 'device-start') {
    console.log(JSON.stringify(await deviceStart(values)));
  } else if (action === 'device-wait') {
    console.log(JSON.stringify(await deviceWait(values)));
  } else if (action === 'probe') {
    console.log(JSON.stringify(await probe(values)));
  } else {
    fail('Usage: register.mjs import-env | device-start --email ADDRESS [--client NAME] | device-wait | probe [--mcp-url URL]');
  }
} catch (error) {
  fail(error instanceof Error ? error.message : 'Harvest registration failed');
}

function importEnvironmentCredential(args) {
  if (args.length !== 0) throw new Error('import-env does not accept arguments');
  const token = (process.env.HARVEST_TOKEN || '').trim();
  if (!/^hvst_live_[A-Za-z0-9_-]{43}$/.test(token)) {
    throw new Error('HARVEST_TOKEN does not contain a valid Harvest credential');
  }
  const apiUrl = (process.env.HARVEST_REGISTRATION_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
  validateEndpoint(apiUrl, 'Harvest registration URL');
  writeConfig({ ...readConfig(), api_url: apiUrl, token });
  return {
    event: 'credential_saved',
    api_key_prefix: createHash('sha256').update(token).digest('hex').slice(0, 12),
    saved: configPath(),
  };
}

// Device authorization (RFC 8628 style): the owner approves this agent with one click in an email
// from Harvest; the key comes back to this process only and is saved without being printed.
async function deviceStart(args) {
  let email = '';
  let client = 'AI agent';
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--email') email = requiredValue(args, ++index, '--email');
    else if (args[index] === '--client') client = requiredValue(args, ++index, '--client');
    else throw new Error(`Unknown device-start option: ${args[index]}`);
  }
  if (!email) throw new Error('device-start requires --email');
  const apiUrl = registrationApiUrl();
  const response = await postJson(`${apiUrl}/api/device/register`, { email, client_name: client, device_name: hostname() });
  if (response.status === 429) throw new Error('Too many registration emails; try again later');
  if (!response.ok) throw new Error(`Harvest registration failed: ${response.body.error || `HTTP ${response.status}`}`);
  const { device_code: deviceCode, user_code: userCode, expires_in: expiresIn, interval } = response.body;
  if (typeof deviceCode !== 'string' || typeof userCode !== 'string') throw new Error('Harvest registration response was invalid');
  writeConfig({ ...readConfig(), api_url: apiUrl, pending_device: {
    device_code: deviceCode, interval: Number(interval) || 5, expires_at: Date.now() + (Number(expiresIn) || 900) * 1000,
  } });
  return { event: 'approval_sent', email, user_code: userCode, expires_in: expiresIn };
}

/** Polls up to ~100 s (under common 2-minute tool limits); run it again while it says approval_pending. */
async function deviceWait(args) {
  if (args.length !== 0) throw new Error('device-wait does not accept arguments');
  const config = readConfig();
  const pending = config.pending_device;
  if (!pending?.device_code) throw new Error('No pending approval; run device-start first');
  const apiUrl = typeof config.api_url === 'string' ? config.api_url : registrationApiUrl();
  validateEndpoint(apiUrl, 'Harvest registration URL');
  let interval = Math.max(1, Number(pending.interval) || 5);
  const until = Math.min(Date.now() + Number(process.env.HARVEST_DEVICE_WAIT_MS || 100_000), Number(pending.expires_at) || Infinity);
  while (Date.now() < until) {
    await new Promise((done) => setTimeout(done, interval * 1000));
    let response;
    try {
      response = await postJson(`${apiUrl}/api/device/token`, { device_code: pending.device_code });
    } catch {
      continue;
    }
    const error = response.body.error;
    if (response.ok && /^hvst_live_[A-Za-z0-9_-]{43}$/.test(response.body.access_token || '')) {
      const { pending_device: _done, ...rest } = readConfig();
      const token = response.body.access_token;
      writeConfig({ ...rest, api_url: apiUrl, token });
      return { event: 'credential_saved', api_key_prefix: createHash('sha256').update(token).digest('hex').slice(0, 12), saved: configPath() };
    }
    if (error === 'slow_down') interval = Number(response.body.interval) || interval + 5;
    else if (error === 'access_denied') return clearPending('approval_denied');
    else if (error === 'expired_token' || error === 'invalid_grant') return clearPending('approval_expired');
    // authorization_pending, rate limits and 5xx: keep polling.
  }
  if (Date.now() >= (Number(pending.expires_at) || Infinity)) return clearPending('approval_expired');
  writeConfig({ ...readConfig(), pending_device: { ...pending, interval } });
  return { event: 'approval_pending' };
}

function clearPending(event) {
  const { pending_device: _gone, ...rest } = readConfig();
  writeConfig(rest);
  return { event };
}

function registrationApiUrl() {
  const apiUrl = (process.env.HARVEST_REGISTRATION_API_URL || DEFAULT_API_URL).replace(/\/+$/, '');
  validateEndpoint(apiUrl, 'Harvest registration URL');
  return apiUrl;
}

async function postJson(url, body) {
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
  } catch {
    throw new Error('Harvest endpoint is unavailable');
  }
  const parsed = await response.json().catch(() => ({}));
  return { ok: response.ok, status: response.status, body: parsed && typeof parsed === 'object' ? parsed : {} };
}

async function probe(args) {
  const config = readConfig();
  const token = typeof config.token === 'string' && config.token.trim() === config.token ? config.token : '';
  if (!token) throw new Error('No saved Harvest API key; run device-start and device-wait first');
  let mcpUrl = typeof config.api_url === 'string' ? `${config.api_url.replace(/\/+$/, '')}/mcp` : '';
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === '--mcp-url') mcpUrl = requiredValue(args, ++index, '--mcp-url');
    else throw new Error(`Unknown probe option: ${args[index]}`);
  }
  if (!mcpUrl) throw new Error('MCP URL is required');
  validateEndpoint(mcpUrl, 'MCP URL');
  const sessionId = await initializeMcp(mcpUrl, token);
  return { event: 'mcp_probe_pass', session_created: Boolean(sessionId) };
}

async function initializeMcp(url, token) {
  const protocolVersion = '2025-06-18';
  const initializeId = 'harvest-registration-probe';
  let sessionId = '';
  try {
    let response;
    try {
      response = await fetch(url, {
        method: 'POST',
        headers: mcpHeaders(token, '', protocolVersion),
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: initializeId,
          method: 'initialize',
          params: {
            protocolVersion,
            capabilities: {},
            clientInfo: { name: 'harvest-registration-probe', version: '1' },
          },
        }),
        signal: AbortSignal.timeout(30_000),
      });
    } catch {
      throw new Error('Harvest endpoint is unavailable');
    }
    const source = await response.text();
    if (!response.ok) throw new Error(`Harvest MCP probe failed HTTP ${response.status}`);
    const message = parseInitializeResponse(source, response.headers.get('content-type') || '', initializeId);
    if (message.id !== initializeId || !Object.hasOwn(message, 'result')) {
      throw new Error('Harvest MCP initialize response was invalid');
    }
    sessionId = response.headers.get('mcp-session-id') || '';
    const notification = await fetch(url, {
      method: 'POST',
      headers: mcpHeaders(token, sessionId, protocolVersion),
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }),
      signal: AbortSignal.timeout(30_000),
    });
    await notification.arrayBuffer();
    if (!notification.ok) throw new Error(`Harvest MCP initialized notification failed HTTP ${notification.status}`);
    return sessionId;
  } finally {
    if (sessionId) {
      try {
        const response = await fetch(url, {
          method: 'DELETE',
          headers: mcpHeaders(token, sessionId, protocolVersion),
          signal: AbortSignal.timeout(30_000),
        });
        await response.arrayBuffer();
      } catch {
        // Closing the short-lived verification session is best-effort.
      }
    }
  }
}

function parseInitializeResponse(source, contentType, initializeId) {
  const payloads = contentType.toLowerCase().includes('text/event-stream')
    ? source.split(/\r?\n/).filter((line) => line.startsWith('data:')).map((line) => line.slice(5).trim())
    : [source.trim()];
  for (const payload of payloads) {
    if (!payload || payload === '[DONE]') continue;
    try {
      const parsed = JSON.parse(payload);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.id === initializeId) {
        return parsed;
      }
    } catch {
      continue;
    }
  }
  throw new Error('Harvest MCP initialize response was invalid');
}

function mcpHeaders(token, sessionId, protocolVersion) {
  return {
    Authorization: `Bearer ${token}`,
    Accept: 'application/json, text/event-stream',
    'Content-Type': 'application/json',
    'MCP-Protocol-Version': protocolVersion,
    ...(sessionId ? { 'Mcp-Session-Id': sessionId } : {}),
  };
}

function configPath() {
  return process.env.HARVEST_CONFIG_PATH || resolve(homedir(), '.harvest-hosted', 'config.json');
}

function readConfig() {
  try {
    const parsed = JSON.parse(readFileSync(configPath(), 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function writeConfig(config) {
  const path = configPath();
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try {
    renameSync(temporaryPath, path);
  } catch (error) {
    if (!existsSync(path)) throw error;
    rmSync(path, { force: true });
    renameSync(temporaryPath, path);
  }
  if (process.platform !== 'win32') chmodSync(path, 0o600);
}

function validateEndpoint(value, label) {
  let endpoint;
  try { endpoint = new URL(value); } catch { throw new Error(`${label} is invalid`); }
  const loopback = ['127.0.0.1', 'localhost', '::1'].includes(endpoint.hostname);
  if (endpoint.protocol !== 'https:' && !(loopback && endpoint.protocol === 'http:')) {
    throw new Error(`${label} must use HTTPS, except loopback offline tests`);
  }
  if (endpoint.username || endpoint.password || endpoint.search || endpoint.hash) {
    throw new Error(`${label} must not contain credentials, query, or fragment`);
  }
}

function requiredValue(args, index, option) {
  if (!args[index]) throw new Error(`${option} requires a value`);
  return args[index];
}

function fail(message) {
  console.error(`harvest-register: ${message}`);
  process.exit(1);
}
