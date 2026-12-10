#!/usr/bin/env node

import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const tempHome = await mkdtemp(join(tmpdir(), 'harvest-skill-registration-'));
const configPath = join(tempHome, 'config.json');
const rawToken = `hvst_live_${'a'.repeat(43)}`;
const requests = [];
let devicePolls = 0;

const server = createServer(async (request, response) => {
  let body = '';
  for await (const chunk of request) body += chunk.toString();
  requests.push({
    path: new URL(request.url || '/', 'http://test').pathname,
    method: request.method,
    body: body ? JSON.parse(body) : null,
    authorization: request.headers.authorization,
  });
  response.setHeader('Content-Type', 'application/json');
  if (request.url === '/api/device/register') {
    response.end(JSON.stringify({ device_code: `device-${JSON.parse(body).email}`, user_code: 'BCDF-GHJK', verification_uri: 'x', expires_in: 900, interval: 1 }));
    return;
  }
  if (request.url === '/api/device/token') {
    const device = JSON.parse(body).device_code;
    const answer = device === 'device-denied@example.com' ? { error: 'access_denied' }
      : (devicePolls += 1) === 1 ? { error: 'authorization_pending' } : devicePolls === 2 ? { error: 'slow_down', interval: 1 }
        : { access_token: rawToken, token_type: 'Bearer' };
    response.statusCode = answer.access_token ? 200 : 400;
    response.end(JSON.stringify(answer));
    return;
  }
  if (request.url === '/mcp' && body && JSON.parse(body).method === 'initialize') {
    response.setHeader('Mcp-Session-Id', 'registration-smoke');
    response.setHeader('Content-Type', 'text/event-stream');
    response.end(`event: message\ndata: ${JSON.stringify({
      jsonrpc: '2.0', id: 'harvest-registration-probe', result: {},
    })}\n\n`);
    return;
  }
  response.statusCode = request.method === 'DELETE' ? 200 : 202;
  response.end();
});

try {
  await new Promise((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake gateway did not bind');
  const apiUrl = `http://127.0.0.1:${address.port}`;
  const fakeCodex = join(tempHome, 'fake-codex.cjs');
  await writeFile(fakeCodex, [
    "if (process.argv[2] === 'mcp' && process.argv[3] === 'get') {",
    "  console.error(\"No MCP server named 'harvest-hosted' found\");",
    '  process.exit(1);',
    '}',
    "if (process.argv[2] !== 'mcp' || process.argv[3] !== 'add') process.exit(2);",
  ].join('\n'));
  if (process.platform === 'win32') {
    await writeFile(join(tempHome, 'codex.cmd'), `@"${process.execPath}" "%~dp0fake-codex.cjs" %*\r\n`);
  } else {
    const executable = join(tempHome, 'codex');
    await writeFile(executable, `#!${process.execPath}\nrequire('./fake-codex.cjs');\n`);
    await chmod(executable, 0o755);
  }
  const env = {
    ...process.env,
    HOME: tempHome,
    USERPROFILE: tempHome,
    CODEX_HOME: join(tempHome, '.codex'),
    HARVEST_CONFIG_PATH: configPath,
    PATH: `${tempHome}${delimiter}${process.env.PATH || ''}`,
  };

  const skill = await readFile(join(root, 'skills', 'harvest', 'SKILL.md'), 'utf8');
  requireText(skill, 'scripts/register.mjs');
  requireText(skill, 'HARVEST_REGISTRATION_API_URL');

  const imported = await expectPass(
    ['scripts/register.mjs', 'import-env'],
    {
      ...env,
      HARVEST_TOKEN: rawToken,
      HARVEST_REGISTRATION_API_URL: apiUrl,
    },
  );
  assertJson(imported.stdout, {
    event: 'credential_saved',
    api_key_prefix: createHash('sha256').update(rawToken).digest('hex').slice(0, 12),
    saved: configPath,
  });
  const importedSaved = JSON.parse(await readFile(configPath, 'utf8'));
  if (importedSaved.token !== rawToken || importedSaved.api_url !== apiUrl) {
    throw new Error('imported environment credential config mismatch');
  }
  if (process.platform !== 'win32' && ((await stat(configPath)).mode & 0o777) !== 0o600) {
    throw new Error('imported environment credential config mode is not 0600');
  }

  const probe = await expectPass([
    'scripts/register.mjs', 'probe', '--mcp-url', `${apiUrl}/mcp`,
  ], env);
  assertJson(probe.stdout, { event: 'mcp_probe_pass' });

  const combinedOutput = `${imported.stdout}${imported.stderr}${probe.stdout}${probe.stderr}`;
  if (combinedOutput.includes(rawToken)) {
    throw new Error('credential material leaked to process output');
  }
  const saved = JSON.parse(await readFile(configPath, 'utf8'));
  if (saved.token !== rawToken || saved.api_url !== apiUrl) throw new Error('saved registration config mismatch');
  if (process.platform !== 'win32' && ((await stat(configPath)).mode & 0o777) !== 0o600) {
    throw new Error('registration config mode is not 0600');
  }

  const registrationSource = await readFile(resolve(root, 'scripts', 'register.mjs'), 'utf8');
  if (/api\/register\/(?:send|verify)|action === '(?:send|verify)'/.test(registrationSource)) {
    throw new Error('email-code registration remains reachable in the public helper');
  }

  const expectedPaths = ['/mcp', '/mcp', '/mcp'];
  if (JSON.stringify(requests.map((request) => request.path)) !== JSON.stringify(expectedPaths)) {
    throw new Error(`unexpected request path sequence: ${requests.map((request) => request.path).join(',')}`);
  }
  for (const request of requests) {
    if (request.authorization !== `Bearer ${rawToken}`) throw new Error('MCP request missed saved bearer token');
  }
  // Device authorization: one approval click by the owner, the key saved without ever being printed.
  await rm(configPath, { force: true });
  requests.length = 0;
  const deviceEnv = { ...env, HARVEST_REGISTRATION_API_URL: apiUrl, HARVEST_DEVICE_WAIT_MS: '20000' };
  const started = await expectPass(['scripts/register.mjs', 'device-start', '--email', 'owner@example.com', '--client', 'Claude Code'], deviceEnv);
  assertJson(started.stdout, { event: 'approval_sent', user_code: 'BCDF-GHJK', email: 'owner@example.com' });
  if (JSON.parse(started.stdout).device_code) throw new Error('device-start printed the device code');
  const registered = requests.find((request) => request.path === '/api/device/register');
  if (registered?.body.client_name !== 'Claude Code' || !registered.body.device_name) throw new Error('device-start did not name the agent and device');
  const waited = await expectPass(['scripts/register.mjs', 'device-wait'], deviceEnv);
  assertJson(waited.stdout, { event: 'credential_saved', saved: configPath,
    api_key_prefix: createHash('sha256').update(rawToken).digest('hex').slice(0, 12) });
  const deviceSaved = JSON.parse(await readFile(configPath, 'utf8'));
  if (deviceSaved.token !== rawToken || deviceSaved.pending_device) throw new Error('device flow did not save the key and clear the pending approval');
  if (process.platform !== 'win32' && ((await stat(configPath)).mode & 0o777) !== 0o600) throw new Error('device config mode is not 0600');
  if (requests.filter((request) => request.path === '/api/device/token').length !== 3) throw new Error('device-wait did not poll through pending and slow_down');
  if (`${started.stdout}${started.stderr}${waited.stdout}${waited.stderr}`.includes(rawToken)) throw new Error('device flow leaked the key to output');
  const deniedStart = await expectPass(['scripts/register.mjs', 'device-start', '--email', 'denied@example.com'], deviceEnv);
  assertJson(deniedStart.stdout, { event: 'approval_sent' });
  assertJson((await expectPass(['scripts/register.mjs', 'device-wait'], deviceEnv)).stdout, { event: 'approval_denied' });
  if (JSON.parse(await readFile(configPath, 'utf8')).pending_device) throw new Error('a denied approval stayed pending');

  console.log('PASS device_flow=green dashboard_key_import_mcp=green email_registration=absent output_secrets=0 config_mode=private');
} finally {
  await new Promise((done) => server.close(() => done()));
  await rm(tempHome, { recursive: true, force: true });
}

function expectPass(args, env) {
  return new Promise((done, reject) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    child.stderr.on('data', (chunk) => { stderr += chunk.toString(); });
    child.once('close', (code) => {
      if (code === 0) done({ stdout, stderr });
      else reject(new Error(`command failed exit=${code}: ${args.join(' ')}\n${stderr}`));
    });
  });
}

function assertJson(source, expected) {
  const actual = JSON.parse(source);
  for (const [key, value] of Object.entries(expected)) {
    if (actual[key] !== value) throw new Error(`JSON field ${key} mismatch`);
  }
}

function requireText(source, expected) {
  if (!source.includes(expected)) throw new Error(`installed skill missing ${expected}`);
}
