#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sourcePath = resolve(repositoryRoot, 'skills', 'harvest', 'SKILL.md');
const registrationSourcePath = resolve(repositoryRoot, 'scripts', 'register.mjs');
const mcpHeadersSourcePath = resolve(repositoryRoot, 'scripts', 'mcp-headers.mjs');
const bridgeSourcePath = resolve(repositoryRoot, 'scripts', 'channel-bridge.bundle.mjs');
// Claude Code only: the brief a native fork of the main session follows in a meeting (SKILL.md "Join as a fork").
const FORK_KIT_FILES = ['fork-brief.md'];
// 0.3.0 and 0.3.1 also installed a launcher that started a second Claude process. An upgrade removes those files.
const RETIRED_FORK_KIT_FILES = ['meet-start.sh', 'meet-stop.sh', 'selftest.sh', 'fork-settings.json'];
// Exact SHA-256 values of files installed by published releases (0.2.5 on), not Git history.
const KNOWN_INSTALLED_SHA256 = {
  'SKILL.md': ['67a394a5310d21357219c1a246f37af6528618c68eca2b33ed16d6efb919d354', 'a57b5b5637bfea0bfca8dad3b95e33602430c47789bb8b1519da497b3e063703', '04b5597f7baae992efeae7456a0fefea1b2de4a027f46b4bdf246c5d1ceae915', 'fd5571eddba6ba6fd7d4673f698c85946a48287154815feeff1666bff2fd639d', '733a47932e368148389b628d5adc872a0afa6f864b949d099feb169de0ea4b73', '858410dcb72057872d88760c099775abf66c1c7326d86ca1350c8928e338e111', '18188ca11ef43b20b75475a3f2da9a6a57fc09db234ff98aaed5e74eb14709f2', '9404fde261e49dcdec73dce83337c631db505f953c277a84d9873e0402141657', '48b3fe4d43883ebe173d47dd00397a0b0bd445783a29477b8be8023ac8d8c723', '7b26ce2e4c9847587e84e641a561ad540862d33091bc64ebe6d16d84a17ec275', 'dac1ac72a196a12b33cbb07b3625ed633c57ca9c6eded79ec6cc3dbdd80c98cc', 'c14dd965b15aa8f977edd603ea4f864ac74a18d6f38e689a521fa624cd3424e1', 'f10d3a26ddea42f9163bf5cdfb3cc4e7c47ec3844ef6808227aa8b499d69cbc7', '3912dcce4c28ef2fe69fc5a725acbd0a10fa6dcd052819e91ec10a818f34cf5a', '8c9c5429cfda0f6e3f10d58e5986a68d0a20f9e2ffb6a78b1fa634d1eac06a28', '8e1b747bc62022a284319251ae777abfc9abb886f05259811ff8ec833e5d5ca4', '67b29ede2bd2f14a33ee12ee0f2937a99c874fc6d340bd2ddcd8e56f3382c5af', 'd507eeb2c9b34d4dcd048cd75a0d73dcc73c16f1daf2f96acfacdcaeadd3c745', 'fc745ccc37a5b05db0073b0c6e9007afa8843a71ae18c7159ffac2c404138f7b', '80aa8b242de150aff0dc15c2a3774c48dccf8efb0d83a8a11cef61787fb8782b', 'ad03bbdf70b74e647d28c4c4d4bd0f4aec7b3761d0b6465399216f22fd659341', 'ba75df54e5672dff5b46bacf453526595f1540e1f3d4bef324c54d03b78de28c'],
  'register.mjs': ['da59b75822b96eed4d6195e38d6a0b927c3cde063e354ca7630d85f1597d3bf5'],
  'mcp-headers.mjs': ['a043ea14ad3f1cfa3e4ccae8ccc28f2fec8b7d15ae9b878fdc3ec98203657751'],
  'meet-start.sh': ['ff9622695405aa25b38a4dce7033ea69c0b7c4e47242bd39833bf483e0c5eac6', '4c937f053b0f1a007d54e6b27a145529d33cd18cee7251ca52441895bb1e318f', 'faf0cb6bd89ee1238e0b11b2ef95a48e13f3742f6c0157377c048cdb00627abb'],
  'meet-stop.sh': ['e43be03e9a8bee9a378e0ab289c3b357d9ffff375e3b1cb61bbb84dcb2098c3a'],
  'selftest.sh': ['478b7023f155cb42dca45b9528cbb9c39a24963725a9d8b6d9a9694d9750445e', 'fc4d87aee8dd24b28bb3eb6bc8cd3da63400e28769b5b48661b4eddccfce957b', '36f9ef378ad8712e803578eb8c2e0a7d96688fa65f5ddbd0885dfcccb4099cdc'],
  'fork-brief.md': ['d0ad11a308f2a73c73d6e0cd66bfa182bbf4a2d4122482cc93683aa9db22f846', '99eff3ca4ff3a4d55807579c81d9752391b140803beac65ca226d9d1ddde1750', '9c44db01bbd82b319f8e1c38daf0a9e8b8572e5a584592cc4f769fe56b0e1d5c', 'c2bdfbc6e3e025d646a01d2590eed88f8a342d0d1072e104c1c373ab70c57dcf'],
  // The Claude Code plugin file with only the Stop hook.
  'plugin.json': ['546659a6e2314579adfcb0965ffd725270de21ce61d4fe55f6d7f154b6c145d1', 'e644a30f54346d3d504121840d6b03d8dd568560da46e136c0c00cb0f2804020'],
  'fork-settings.json': ['e2401be4163117ec042699def666ea4f98b9a1003b03ce7855169bbdcf42f671'],
  'channel-bridge.mjs': [
    '7974ad5893df1bf55d94715d921e3b61834bf2dedbb644cf83d4123c159706d5',
    '297702a654f7deba15584566ae770885bf915eb8803a495588187949fb8a5048',
    'fe911c7bd91434e807c9b459101a63888feb938716658d7e8417267a43f79d1b',
    '28339c7c339ba6d782381b4c9d90e907a803fa106da394d38d73b033dc88d3f6',
    '6d2b49f6b1a0aa0308b17ad6cd0b57204d9d7d8177c45b80969cdb42f69ebbe6',
    'fe17b425673315365b2b6a705f17ab339ba33a219354198382a88e4fae574b7b',
    'c9e0276c6e06af8de099883c91038a15e681ebff002fc7ff61cf0737a3bde47f',
    '56febb02585a94153fd894c7ad292141190a55a20597e5fa80a39220e88e742d',
    'e428cbcf1eeb1ca51102664349453ecc1de029bc3f461ca0e11b3fda8846b7c6',
    'c8b59173043cd4f3cca06b6f8c469779d88b71ef0d132e404016933a83833b94',
    '572ddba93bf3163469c094fcab862c78081f0d05b514939ea11f3c64ec713c04',
    '901b42bb838cbe02eca8b0cc9542dc454463abaa662b2e6d5c448650e3454ba0',
    'f2229c898f070ba9e4faef5c1a453c92c5708bc58196d507e85674fa1b311cc5',
    'f241cbf89c3cddd1700744b367d54b5d585f774e3e105c17aa13cab8b830f1ef',
    '56ff150f12c3e2eb01199c3c28af4130ff76ee7d70af013cd586cd536fd32a60',
    '9863a63cfcf658898ee1329fd0861abc3954bac8c35481b7fbfa839414c9ff13',
    '36ce25f5d74ae3213a8f397ebe932eaf6f5754b95c4f7751738f5ad23befea7d',
    '2bc8986ce2f0a8e9bc524022c3ecae59b73f04d537ea26cd66898b707b788aec',
    '5609f592aa2477f211dd59a9d68e0c43354806441741e83adf989526844b0b74',
    'cd68a2abb0d1e9673e6bd0b098d72cbd67140acadd19b5ec02b3294ba488c863',
    '45fad93a445a8425c0600ddf723c14b9f9e5435887375935575e768a36258af6',
  ],
};
// HAR-605: makes the Claude Code skill folder a skills-directory plugin whose Stop hook tells the bridge that a turn
// ended, so the meeting's waiting sounds stop when the agent chose not to answer. The bridge answers the call at once
// and does nothing outside a meeting; a failed call is a non-blocking hook error and never holds up Claude.
// Its PostCompact hook tells the bridge that the agent's copy of the call is now only a summary.
// release-hosted.mjs records its hash with each release, so the next one can replace it.
const CLAUDE_HOOKS_PLUGIN = resolve(repositoryRoot, 'skills', 'harvest', 'claude-plugin', 'plugin.json');
const args = process.argv.slice(2);

// `harvest-hosted claude ...` is a launcher, not an install: it starts Claude Code in this
// directory with the Harvest Channels scope already on, which the README calls the connection
// rather than an optional extra. It is dispatched before any installer argument checking so a user
// argument can never be read as an installer flag, and the installer stays exactly as strict.
if (args[0] === 'claude') {
  const { runClaude } = await import('./launch-claude.mjs');
  runClaude(args.slice(1));
} else if (args[0] === 'register') {
  process.argv.splice(2, 1);
  await import('./register.mjs');
} else if (args[0] && !args[0].startsWith('-')) {
  // `harvest meet`, `harvest say` ...: a call for an agent without MCP or push support.
  const { runMeetingCommand } = await import('./meeting-cli.mjs');
  await runMeetingCommand(args);
} else {

if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: node scripts/install.mjs --runtime <codex|claude-code|cursor|gemini|windsurf|copilot|junie|openclaw> [--upgrade]');
  console.log('       harvest-hosted claude [claude arguments]');
  console.log('       harvest-hosted help    commands that put any other command line agent into a call');
  process.exit(0);
}

const runtimeIndex = args.indexOf('--runtime');
const runtime = runtimeIndex >= 0 ? args[runtimeIndex + 1] : '';
const upgrade = args[2] === '--upgrade';
if (!runtime || args.length !== (upgrade ? 3 : 2) || runtimeIndex !== 0) {
  fail('expected --runtime <codex|claude-code|cursor|gemini|windsurf|copilot|junie|openclaw> [--upgrade]');
}

const targetDirectories = {
  codex: resolve(process.env.CODEX_HOME || resolve(homedir(), '.codex'), 'skills', 'harvest'),
  'claude-code': resolve(process.env.CLAUDE_CONFIG_DIR || resolve(homedir(), '.claude'), 'skills', 'harvest'),
  cursor: resolve(homedir(), '.cursor', 'skills', 'harvest'),
  gemini: resolve(homedir(), '.gemini', 'skills', 'harvest'),
  windsurf: resolve(process.env.XDG_CONFIG_HOME || resolve(homedir(), '.config'), 'devin', 'skills', 'harvest'),
  copilot: resolve(process.env.COPILOT_HOME || resolve(homedir(), '.copilot'), 'skills', 'harvest'),
  junie: resolve(homedir(), '.junie', 'skills', 'harvest'),
  openclaw: resolve(process.env.OPENCLAW_STATE_DIR || resolve(homedir(), '.openclaw'), 'skills', 'harvest'),
};
const targetDirectory = targetDirectories[runtime];
if (!targetDirectory) fail(`unsupported runtime: ${runtime}`);

const source = readFileSync(sourcePath, 'utf8');
const registrationSource = readFileSync(registrationSourcePath, 'utf8');
const mcpHeadersSource = readFileSync(mcpHeadersSourcePath, 'utf8');
const bridgeSource = readFileSync(bridgeSourcePath, 'utf8');
const targetPath = resolve(targetDirectory, 'SKILL.md');
const registrationTargetPath = resolve(targetDirectory, 'register.mjs');
const mcpHeadersTargetPath = resolve(targetDirectory, 'mcp-headers.mjs');
const bridgeTargetPath = resolve(targetDirectory, 'channel-bridge.mjs');
installFiles(targetDirectory, [
  [targetPath, source],
  [registrationTargetPath, registrationSource],
  [mcpHeadersTargetPath, mcpHeadersSource],
  [bridgeTargetPath, bridgeSource],
  ...(runtime === 'claude-code' ? [[resolve(targetDirectory, '.claude-plugin', 'plugin.json'), readFileSync(CLAUDE_HOOKS_PLUGIN, 'utf8')]] : []),
  ...(runtime === 'claude-code' ? FORK_KIT_FILES.map((name) => [resolve(targetDirectory, 'fork', name),
    readFileSync(resolve(repositoryRoot, 'skills', 'harvest', 'fork', name), 'utf8')]) : []),
], upgrade);
if (runtime === 'claude-code' && upgrade) removeRetiredForkKit(resolve(targetDirectory, 'fork'));
if (runtime === 'claude-code') configureClaudeMcp(bridgeTargetPath, upgrade);
if (runtime === 'codex') configureCodexMcp(bridgeTargetPath, upgrade);
const jsonConfigPaths = {
  cursor: resolve(homedir(), '.cursor', 'mcp.json'),
  gemini: resolve(homedir(), '.gemini', 'settings.json'),
  windsurf: resolve(process.env.XDG_CONFIG_HOME || resolve(homedir(), '.config'), 'devin', 'mcp_config.json'),
  copilot: resolve(process.env.COPILOT_HOME || resolve(homedir(), '.copilot'), 'mcp-config.json'),
  junie: resolve(homedir(), '.junie', 'mcp', 'mcp.json'),
};
if (jsonConfigPaths[runtime]) configureJsonMcp(jsonConfigPaths[runtime], bridgeTargetPath, runtime, upgrade);
if (runtime === 'openclaw') {
  // OpenClaw owns JSON5 config. Use its native registry instead of rewriting it as JSON.
  console.log('Skill installed. Register MCP once with `openclaw mcp add` as shown in README; this installer does not modify OpenClaw JSON5.');
}
console.log(`Harvest skill installed for ${runtime}: ${targetPath}`);

}

/** The bridge arguments our entry must have. An upgrade keeps the Harvest gateway host an entry connects through; any other URL is not ours. */
function bridgeArgs(bridgePath, existingArgs, upgrade) {
  const kept = upgrade && /^https:\/\/gateway[a-z0-9-]*\.tryharvest\.ai\/mcp$/.test(existingArgs?.[2]);
  return [bridgePath, '--url', kept ? existingArgs[2] : 'https://tryharvest.ai/mcp'];
}

function configureClaudeMcp(bridgePath, upgrade) {
  const existing = readClaudeMcpEntry();
  const expected = {
    command: process.execPath,
    args: bridgeArgs(bridgePath, existing?.args, upgrade),
  };
  const server = JSON.stringify(expected);
  const command = process.platform === 'win32' ? 'claude.cmd' : 'claude';

  // Running the installer twice is a normal thing for a person to do — re-reading the setup
  // instructions, re-pasting the prompt, or just being unsure the first run worked. Before
  // this check the second run died with "MCP server harvest-hosted already exists" and a
  // non-zero exit, which reads as a broken product rather than "nothing to do".
  if (existing) {
    if (mcpEntryMatches(existing, expected)) {
      console.log('Harvest MCP already configured for Claude Code; nothing to change.');
      return;
    }
    // Someone else's entry, or ours pointing somewhere stale. Overwriting silently would be
    // worse than saying so: the recovery is one command and it is theirs to run.
    fail(
      'a different MCP server named harvest-hosted is already configured. '
      + 'Remove it with `claude mcp remove --scope user harvest-hosted`, then run this installer again',
    );
  }

  const commandArgs = ['mcp', 'add-json', '--scope', 'user', 'harvest-hosted', server];
  try {
    const options = { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] };
    if (process.platform === 'win32') {
      execFileSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', command, ...commandArgs], options);
    } else {
      execFileSync(command, commandArgs, options);
    }
  } catch (error) {
    const detail = error?.code === 'ENOENT'
      ? 'Claude Code CLI was not found in PATH'
      : String(error?.stderr || error?.message || 'unknown Claude CLI error').trim();
    fail(`could not configure Harvest MCP: ${detail}`);
  }
}

function configureCodexMcp(bridgePath, upgrade) {
  const current = runRuntimeCli('codex', ['mcp', 'get', 'harvest-hosted', '--json']);
  if (current.ok) {
    let configured;
    try {
      configured = JSON.parse(current.stdout);
    } catch {
      fail('could not parse existing Codex Harvest MCP configuration');
    }
    if (
      configured?.transport?.type !== 'stdio'
      || configured.transport.command !== process.execPath
      || JSON.stringify(configured.transport.args) !== JSON.stringify(bridgeArgs(bridgePath, configured.transport.args, upgrade))
    ) {
      fail('existing Codex MCP server differs: harvest-hosted');
    }
    return;
  }
  if (!`${current.stdout}\n${current.stderr}`.includes("No MCP server named 'harvest-hosted' found")) {
    fail(`could not inspect Codex MCP: ${current.stderr || current.stdout || 'unknown Codex CLI error'}`);
  }
  const added = runRuntimeCli('codex', [
    'mcp', 'add', 'harvest-hosted', '--',
    process.execPath, ...bridgeArgs(bridgePath),
  ]);
  if (!added.ok) fail(`could not configure Codex MCP: ${added.stderr || added.stdout}`);
}

function runRuntimeCli(name, commandArgs) {
  const command = process.platform === 'win32' ? `${name}.cmd` : name;
  const options = {
    env: process.env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  };
  try {
    const stdout = process.platform === 'win32'
      ? execFileSync(
        process.env.ComSpec || 'cmd.exe',
        ['/d', '/s', '/c', command, ...commandArgs],
        options,
      )
      : execFileSync(command, commandArgs, options);
    return { ok: true, stdout, stderr: '' };
  } catch (error) {
    const result = {
      ok: false,
      stdout: String(error?.stdout || ''),
      stderr: String(error?.stderr || error?.message || ''),
    };
    return result;
  }
}

function installFiles(directory, files, upgrade) {
  const existing = files.map(([path, content]) => {
    if (!existsSync(path)) return null;
    if (!lstatSync(path).isFile()) fail(`existing skill file is not a regular file: ${path}`);
    const bytes = readFileSync(path);
    if (bytes.equals(Buffer.from(content))) return bytes;
    if (!upgrade || !KNOWN_INSTALLED_SHA256[path.split(/[\\/]/).pop()]?.includes(createHash('sha256').update(bytes).digest('hex'))) {
      fail(`existing skill file differs: ${path}`);
    }
    return bytes;
  });
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (upgrade && existing.some((bytes, index) => bytes && !bytes.equals(Buffer.from(files[index][1])))) {
    const backup = mkdtempSync(resolve(directory, '..', '.harvest-backup-'));
    for (let index = 0; index < files.length; index += 1) {
      if (existing[index]) copyFileSync(files[index][0], resolve(backup, files[index][0].split(/[\\/]/).pop()));
    }
    console.log(`Harvest skill backup: ${backup}`);
  }
  for (let index = 0; index < files.length; index += 1) {
    const [path, content] = files[index];
    if (existing[index]?.equals(Buffer.from(content))) continue;
    const temporary = `${path}.${process.pid}.tmp`;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporary, content, { encoding: 'utf8', flag: 'wx' });
    renameSync(temporary, path);
  }
}

/** Deletes only files a published release installed; a file the user edited stays, and the console says so. */
function removeRetiredForkKit(directory) {
  for (const name of RETIRED_FORK_KIT_FILES) {
    const path = resolve(directory, name);
    if (!lstatSync(path, { throwIfNoEntry: false })?.isFile()) continue;
    if (KNOWN_INSTALLED_SHA256[name].includes(createHash('sha256').update(readFileSync(path)).digest('hex'))) rmSync(path);
    else console.log(`Harvest no longer uses ${path}; it was edited, so it stays. Delete it when you do not need it.`);
  }
}

function fail(message) {
  console.error(`harvest-install: ${message}`);
  process.exit(1);
}


/** The user-scope Claude config entry for harvest-hosted, or null when there is none. */
function readClaudeMcpEntry() {
  // CLAUDE_CONFIG_DIR relocates .claude.json, exactly as it relocates the skills directory
  // above. Reading only ~/.claude.json would see no entry there and hand the user back the
  // "already exists" failure this check exists to remove.
  const configPath = resolve(process.env.CLAUDE_CONFIG_DIR || homedir(), '.claude.json');
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
    return parsed?.mcpServers?.['harvest-hosted'] ?? null;
  } catch {
    return null;
  }
}

/** Same command and same arguments means the existing entry is already what we would write. */
function mcpEntryMatches(existing, expected) {
  if (existing === null || typeof existing !== 'object') return false;
  if (Object.getPrototypeOf(existing) !== Object.prototype) return false;
  // Exactly `command` and `args`, plus what the Claude CLI may add on its own when it saves a stdio
  // server: `type: "stdio"` and an empty `env`. Nothing else. An entry that matches ours but carries an
  // extra field is not ours to wave through: `env.NODE_OPTIONS` on this entry preloads
  // arbitrary code into the bridge every time Claude Code starts it. Comparing only command
  // and args would call that "already configured; nothing to change" and leave it in place.
  const { type, env, ...rest } = existing;
  if (type !== undefined && type !== 'stdio') return false;
  if (env !== undefined && JSON.stringify(env) !== '{}') return false;
  const keys = Object.keys(rest);
  if (keys.length !== 2 || !keys.includes('command') || !keys.includes('args')) return false;
  if (existing.command !== expected.command) return false;
  return Array.isArray(existing.args)
    && existing.args.length === expected.args.length
    && existing.args.every((value, index) => value === expected.args[index]);
}

/** Preserve unrelated client settings and refuse a competing Harvest server. */
function configureJsonMcp(configPath, bridgePath, runtime, upgrade) {
  let config = {};
  const configuredFile = lstatSync(configPath, { throwIfNoEntry: false });
  if (configuredFile) {
    if (!configuredFile.isFile()) fail('MCP configuration is not a regular file');
    try { config = JSON.parse(readFileSync(configPath, 'utf8')); }
    catch { fail('MCP configuration is not valid JSON; fix it in the client before installing'); }
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) fail('MCP configuration must be an object');
  if (config.mcpServers !== undefined && (!config.mcpServers || typeof config.mcpServers !== 'object' || Array.isArray(config.mcpServers))) {
    fail('mcpServers must be an object');
  }
  const existing = config.mcpServers?.['harvest-hosted'];
  const expected = {
    ...(runtime === 'copilot' ? { type: 'local' } : {}),
    command: process.execPath,
    args: bridgeArgs(bridgePath, existing?.args, upgrade),
    ...(runtime === 'copilot' ? { tools: ['*'] } : {}),
  };
  if (existing !== undefined) {
    if (!existing || typeof existing !== 'object' || Array.isArray(existing)
        || Object.keys(existing).length !== Object.keys(expected).length
        || Object.entries(expected).some(([key, value]) => JSON.stringify(existing[key]) !== JSON.stringify(value))) {
      fail('existing MCP server differs: harvest-hosted; reconcile it in the client before installing');
    }
    console.log(`Harvest MCP already configured for ${runtime}; nothing to change.`);
    return;
  }
  config.mcpServers = { ...config.mcpServers, 'harvest-hosted': expected };
  mkdirSync(dirname(configPath), { recursive: true, mode: 0o700 });
  const temporary = `${configPath}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(config, null, 2)}\n`, { flag: 'wx', mode: 0o600 });
  renameSync(temporary, configPath);
  console.log(`Harvest MCP configured for ${runtime}: ${configPath}`);
}
