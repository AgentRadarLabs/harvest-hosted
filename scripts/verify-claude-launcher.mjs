#!/usr/bin/env node

// Prove the launcher by running it, not by trusting it.
//
// A unit test on argument building would pass while the shipped binary still opened the wrong
// directory, dropped the user's flags or swallowed a non-zero exit — the three things that actually
// matter to someone typing `harvest-hosted claude`. So this spawns the real bin entry with a fake
// `claude` first on PATH that records exactly what it received, and checks the recording.

import { execFileSync, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const binEntry = resolve(repositoryRoot, 'scripts', 'install.mjs');

let failures = 0;
function check(name, condition, detail) {
  if (condition) {
    console.log(`ok   ${name}`);
    return;
  }
  failures += 1;
  console.error(`FAIL ${name}${detail ? ` — ${detail}` : ''}`);
}

/** What npm writes for a package whose command is a script (cmd-shim 7), with `extra` where it puts a script's variables. */
const npmShim = (extra = '') => ['@ECHO off', 'GOTO start', ':find_dp0', 'SET dp0=%~dp0', 'EXIT /b', ':start', 'SETLOCAL',
  'CALL :find_dp0', extra, 'IF EXIST "%dp0%\\node.exe" (', '  SET "_prog=%dp0%\\node.exe"', ') ELSE (', '  SET "_prog=node"',
  '  SET PATHEXT=%PATHEXT:;.JS;=;%', ')', '',
  'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\fake-claude.mjs" %*'].join('\r\n');

/** A stand-in for Claude Code that writes down its argv, cwd and environment, then exits 7. */
function makeFakeClaude(directory, recordPath, shim = npmShim()) {
  const script = [
    '#!/usr/bin/env node',
    "import { readFileSync, writeFileSync } from 'node:fs';",
    `writeFileSync(${JSON.stringify(recordPath)}, JSON.stringify({`,
    '  argv: process.argv.slice(2),',
    '  cwd: process.cwd(),',
    '  env: process.env,',
    '  marked: readFileSync(process.env.HARVEST_CHANNEL_SESSION, "utf8") === String(process.pid),',
    '}));',
    'process.exit(7);',
  ].join('\n');
  const scriptPath = resolve(directory, 'fake-claude.mjs');
  writeFileSync(scriptPath, script);
  if (process.platform === 'win32') {
    writeFileSync(resolve(directory, 'claude.cmd'), `${shim}\r\n`);
    return;
  }
  const unixShim = `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`;
  const shimPath = resolve(directory, 'claude');
  writeFileSync(shimPath, unixShim);
  chmodSync(shimPath, 0o755);
}

const workspace = mkdtempSync(resolve(tmpdir(), 'harvest-launcher-'));
const fakeBin = resolve(workspace, 'bin');
const projectDirectory = resolve(workspace, 'a project with spaces');
const recordPath = resolve(workspace, 'record.json');
mkdirSync(fakeBin, { recursive: true });
mkdirSync(projectDirectory, { recursive: true });
makeFakeClaude(fakeBin, recordPath);

// Quotes, operators, variables and trailing backslashes are what cmd.exe would act on if they were not escaped.
const userArgs = ['--model', 'opus', '-p', 'join the "daily" & echo injected > out.txt | more', '100% %PATH% ^caret !x!',
  'C:\\some dir\\', '\\"', '', 'Привет', '--verbose'];
const run = spawnSync(process.execPath, [binEntry, 'claude', ...userArgs], {
  cwd: projectDirectory,
  env: { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}` },
  encoding: 'utf8',
});

check('launcher exits with Claude\'s own status', run.status === 7, `saw ${run.status}`);

const record = JSON.parse(readFileSync(recordPath, 'utf8'));

check(
  'channels scope is passed, once, ahead of user arguments',
  record.argv[0] === '--dangerously-load-development-channels'
    && record.argv[1] === 'server:harvest-hosted'
    && record.argv.filter((a) => a === '--dangerously-load-development-channels').length === 1,
  JSON.stringify(record.argv),
);

check(
  'user arguments survive in order and are not swallowed',
  JSON.stringify(record.argv.slice(2)) === JSON.stringify(userArgs),
  JSON.stringify(record.argv.slice(2)),
);

// macOS hands out /var but reports /private/var, so compare resolved paths rather than strings.
check(
  'Claude runs in the directory the user was in',
  realpathSync(record.cwd) === realpathSync(projectDirectory),
  `${record.cwd} != ${projectDirectory}`,
);

// The credential belongs in the MCP headers helper, never on a command line other processes can read.
const credentialish = /token|secret|api[-_]?key|credential|bearer/i;
check(
  'no credential is placed on the command line',
  !record.argv.some((argument) => credentialish.test(argument)),
  JSON.stringify(record.argv),
);

const injected = Object.keys(record.env).filter(
  (key) => /^HARVEST_/i.test(key) && !(key in process.env),
);
check('the only Harvest environment added names the file with Claude\'s pid',
  injected.join(',') === 'HARVEST_CHANNEL_SESSION' && record.marked, injected.join(','));
check('the pid file is removed when Claude exits', !existsSync(dirname(record.env.HARVEST_CHANNEL_SESSION)));
check('no argument is run as a command', !existsSync(resolve(projectDirectory, 'out.txt')));

// Line breaks and arguments longer than a cmd.exe line reach Claude whole.
const longArgs = ['-p', 'first line\r\nsecond "line" & more\n', 'x'.repeat(20_000)];
const long = spawnSync(process.execPath, [binEntry, 'claude', ...longArgs], {
  cwd: projectDirectory, env: { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}` }, encoding: 'utf8',
});
check('line breaks and long arguments arrive whole', long.status === 7
  && JSON.stringify(JSON.parse(readFileSync(recordPath, 'utf8')).argv.slice(2)) === JSON.stringify(longArgs), long.stderr);

if (process.platform === 'win32') {
  // A full path, as Scoop writes it, runs directly too.
  const scoopBin = resolve(workspace, 'scoop');
  const scoopRecord = resolve(workspace, 'record-scoop.json');
  const scoopScript = resolve(scoopBin, 'fake-claude.mjs');
  mkdirSync(scoopBin);
  makeFakeClaude(scoopBin, scoopRecord, `@rem ${scoopScript}\r\n@"${process.execPath}" "${scoopScript}" %*`);
  const scoop = spawnSync(process.execPath, [binEntry, 'claude', ...longArgs], {
    cwd: projectDirectory, env: { ...process.env, PATH: `${scoopBin}${delimiter}${process.env.PATH}` }, encoding: 'utf8',
  });
  const scooped = JSON.parse(readFileSync(scoopRecord, 'utf8'));
  check('a .cmd with a full path runs its program directly', scoop.status === 7 && scooped.marked && !scoop.stderr
    && JSON.stringify(scooped.argv.slice(2)) === JSON.stringify(longArgs), scoop.stderr);

  // Which .cmd files run directly, and which go through cmd.exe because they do more than start Claude.
  const setsVariable = '@set ODD_SHIM=kept\r\n';
  const oneCommand = `@"${process.execPath}" "%~dp0fake-claude.mjs" %*`;
  for (const [name, shim, direct] of [
    ['an old program in a comment', `@rem "${process.execPath}" %*\r\n:: "${process.execPath}" %*\r\n${oneCommand}`, true],
    ['a variable set before one command', setsVariable + oneCommand, false],
    ['an added line in an npm .cmd', npmShim('@SET ODD_SHIM=dropped by endLocal'), false],
    ['a variable set before an npm .cmd', setsVariable + npmShim(), false],
    ['an extra argument', `@"${process.execPath}" --no-warnings "%~dp0fake-claude.mjs" %*`, false],
  ]) {
    const directory = resolve(workspace, name);
    const shimRecord = resolve(directory, 'record.json');
    mkdirSync(directory);
    makeFakeClaude(directory, shimRecord, shim);
    const result = spawnSync(process.execPath, [binEntry, 'claude', ...userArgs], {
      cwd: projectDirectory, env: { ...process.env, PATH: `${directory}${delimiter}${process.env.PATH}` }, encoding: 'utf8',
    });
    const seen = existsSync(shimRecord) ? JSON.parse(readFileSync(shimRecord, 'utf8')) : null;
    check(`${name}: ${direct ? 'runs Claude directly' : 'goes through cmd.exe'}`, seen?.marked === direct
      && /not at startup/.test(result.stderr) === !direct
      && JSON.stringify(seen.argv.slice(2)) === JSON.stringify(userArgs)
      && (seen.env.ODD_SHIM === 'kept') === shim.startsWith(setsVariable), result.stderr);
  }

  // A .cmd that does more than start Claude still runs through cmd.exe, so what it sets is kept.
  const oddBin = resolve(workspace, 'odd bin');
  const oddRecord = resolve(workspace, 'record-odd.json');
  mkdirSync(oddBin);
  makeFakeClaude(oddBin, oddRecord,
    `@set ODD_SHIM=kept\r\n@"${process.execPath}" "${resolve(oddBin, 'fake-claude.mjs')}" %*`);
  const odd = (args) => spawnSync(process.execPath, [binEntry, 'claude', ...args], {
    cwd: projectDirectory, env: { ...process.env, PATH: `${oddBin}${delimiter}${process.env.PATH}` }, encoding: 'utf8',
  });
  const refused = odd(['-p', 'one\ntwo']);
  check('an unknown .cmd refuses a line break and does not start', refused.status === 2
    && /line break/.test(refused.stderr) && !existsSync(oddRecord), `${refused.status} ${refused.stderr}`);
  // Its own process is cmd.exe, so the fake cannot find its pid in the file; only the arguments matter here.
  const warned = odd(userArgs);
  const oddRun = JSON.parse(readFileSync(oddRecord, 'utf8'));
  check('an unknown .cmd gets the arguments unchanged',
    JSON.stringify(oddRun.argv.slice(2)) === JSON.stringify(userArgs) && oddRun.env.ODD_SHIM === 'kept');
  check('an unknown .cmd warns that the agent is not online at startup', /not at startup/.test(warned.stderr), warned.stderr);
}

// Passing the flag yourself must not double it up.
const secondRecord = resolve(workspace, 'record-2.json');
makeFakeClaude(fakeBin, secondRecord);
spawnSync(process.execPath, [
  binEntry, 'claude', '--dangerously-load-development-channels', 'server:harvest-hosted', '--resume',
], { cwd: projectDirectory, env: { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}` } });
const repeated = JSON.parse(readFileSync(secondRecord, 'utf8'));
check(
  'an explicitly passed scope is not duplicated',
  repeated.argv.filter((a) => a === '--dangerously-load-development-channels').length === 1
    && repeated.argv[repeated.argv.length - 1] === '--resume',
  JSON.stringify(repeated.argv),
);

// The installer must remain exactly as strict as before the launcher existed.
const strictness = [
  { args: [], expected: 1 },
  { args: ['--runtime'], expected: 1 },
  { args: ['--runtime', 'bogus'], expected: 1 },
  { args: ['--runtime', 'codex', '--extra'], expected: 1 },
];
for (const attempt of strictness) {
  const result = spawnSync(process.execPath, [binEntry, ...attempt.args], { encoding: 'utf8' });
  check(
    `installer still fails closed: ${JSON.stringify(attempt.args)}`,
    result.status === attempt.expected,
    `saw ${result.status}`,
  );
}

// A missing Claude CLI has to say so plainly rather than look like a Harvest failure.
const emptyBin = resolve(workspace, 'empty-bin');
mkdirSync(emptyBin, { recursive: true });
const missing = spawnSync(process.execPath, [binEntry, 'claude'], {
  cwd: projectDirectory,
  env: { ...process.env, PATH: emptyBin },
  encoding: 'utf8',
});
check(
  'a missing Claude CLI is reported, not swallowed',
  missing.status === 127 && /not found in PATH/.test(missing.stderr || ''),
  `${missing.status} ${String(missing.stderr).trim()}`,
);

// The published package has to actually carry the launcher.
const manifest = JSON.parse(readFileSync(resolve(repositoryRoot, 'package.json'), 'utf8'));
check(
  'launcher is included in the published files list',
  manifest.files.includes('scripts/launch-claude.mjs'),
  manifest.files.join(','),
);

// HAR-594: --voice starts a lean meeting session and never resumes the long main-session history.
const { buildClaudeArgs } = await import('./launch-claude.mjs');
const briefPath = resolve(workspace, 'voice-brief.md');
writeFileSync(briefPath, 'Owner wants a status call.');
const voice = buildClaudeArgs(['--voice', '--model', 'opus', 'Join https://meet.google.com/abc-defg-hij'], briefPath);
check(
  '--voice adds low effort and the brief, and is not forwarded',
  JSON.stringify(voice) === JSON.stringify(['--dangerously-load-development-channels', 'server:harvest-hosted',
    '--effort', 'low', '--append-system-prompt-file', briefPath, '--model', 'opus', 'Join https://meet.google.com/abc-defg-hij']),
  JSON.stringify(voice),
);
check(
  '--voice keeps an explicit effort and skips a missing brief',
  JSON.stringify(buildClaudeArgs(['--voice', '--effort', 'medium'], resolve(workspace, 'absent.md')))
    === JSON.stringify(['--dangerously-load-development-channels', 'server:harvest-hosted', '--effort', 'medium']),
);
check('--voice keeps a faster in-call model',
  JSON.stringify(buildClaudeArgs(['--voice', '--model', 'haiku'], resolve(workspace, 'absent.md')))
    === JSON.stringify(['--dangerously-load-development-channels', 'server:harvest-hosted', '--effort', 'low', '--model', 'haiku']));
for (const history of ['--resume', '--continue', '-c', '--fork-session']) {
  let refused = false;
  try { buildClaudeArgs(['--voice', history], briefPath); } catch { refused = true; }
  check(`--voice refuses ${history}`, refused);
}
const refusedRun = spawnSync(process.execPath, [binEntry, 'claude', '--voice', '--continue'], {
  cwd: projectDirectory, env: { ...process.env, PATH: `${fakeBin}${delimiter}${process.env.PATH}` }, encoding: 'utf8',
});
check('a refused --voice exits 2 before starting Claude', refusedRun.status === 2 && /fresh session/.test(refusedRun.stderr),
  `${refusedRun.status} ${refusedRun.stderr}`);

if (failures) {
  console.error(`\n${failures} launcher check(s) failed`);
  process.exit(1);
}
console.log('\nlauncher verified');
