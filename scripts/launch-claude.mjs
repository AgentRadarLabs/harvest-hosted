#!/usr/bin/env node

// Start Claude Code with the Harvest Channels scope already on.
//
// Harvest sends meeting events — someone spoke, someone joined, the screen changed — over an MCP
// channel, and Claude Code only listens on channels a session was launched with. Every agent that
// forgot the flag looked like a broken product: the bot sat in the meeting and never woke up. The
// flag is not something a user should have to remember, so it lives here.
//
//   harvest-hosted claude [any claude arguments]
//   harvest-hosted claude --voice [--model sonnet|haiku] "Join <meet url>"   (lean in-call session, HAR-598)
//
// Everything after `claude` is forwarded untouched and in order, the working directory is the one
// the user was in, and Claude's exit status is this process's exit status. Nothing about the
// credential goes through here: authorization stays in the MCP headers helper the installer wrote,
// so a token can never appear in a process listing.

import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { delimiter, extname, resolve } from 'node:path';

const CHANNEL_SCOPE = 'server:harvest-hosted';
const CHANNEL_FLAG = '--dangerously-load-development-channels';

// HAR-594: every reply re-reads the whole context; a meeting run from a fork of a long main session took 4.5 s (p50) to
// decide each reply. `--voice` starts a lean session instead: fresh, low effort, plus the brief the main session wrote,
// and it refuses the flags that would carry the old history back in.
const HISTORY_FLAGS = new Set(['--resume', '-r', '--continue', '-c', '--fork-session']);

export function buildClaudeArgs(userArgs, briefPath = resolve(homedir(), '.harvest-hosted', 'voice-brief.md')) {
  // The flag goes first so a user argument can never end up as its value, and it is not repeated if
  // the caller already passed it themselves.
  const alreadyScoped = userArgs.some(
    (arg, index) => arg === CHANNEL_FLAG && userArgs[index + 1] === CHANNEL_SCOPE,
  );
  let args = alreadyScoped ? [...userArgs] : [CHANNEL_FLAG, CHANNEL_SCOPE, ...userArgs];
  if (!userArgs.includes('--voice')) return args;
  const history = userArgs.find((arg) => HISTORY_FLAGS.has(arg));
  if (history) throw new Error(`--voice starts a fresh session; ${history} would carry the old history into every reply`);
  args = args.filter((arg) => arg !== '--voice');
  const voice = [
    ...(userArgs.includes('--effort') ? [] : ['--effort', 'low']),
    ...(existsSync(briefPath) ? ['--append-system-prompt-file', briefPath] : []),
  ];
  return [...args.slice(0, 2), ...voice, ...args.slice(2)];
}

/**
 * What to spawn. Windows: Node does not start a .cmd (npm's claude) without a shell, and cmd.exe cuts an argument at a
 * line break and limits its length, so the program behind the .cmd runs directly. An unknown .cmd goes through cmd.exe.
 */
function claudeCommand(args) {
  if (process.platform !== 'win32') return { command: 'claude', args };
  const directories = (process.env.PATH ?? '').split(delimiter).filter(Boolean);
  for (const directory of directories) {
    const native = resolve(directory, 'claude.exe');
    if (existsSync(native)) return { command: native, args };
    const shim = resolve(directory, 'claude.cmd');
    if (existsSync(shim)) {
      const target = shimTarget(shim, directory);
      if (target) {
        return extname(target).toLowerCase() === '.exe' ? { command: target, args }
          : { command: process.execPath, args: [target, ...args] };
      }
      if (args.some((arg) => /[\r\n]/.test(arg))) {
        throw new Error(`${shim} cannot take an argument with a line break; put the text on one line`);
      }
      console.error(`harvest-hosted: ${shim} is not a plain npm or Scoop shim, so it runs through cmd.exe. `
        + 'Your agent then comes online at its first Harvest call, not at startup.');
      const line = [shim.replace(CMD_META, '^$1'), ...args.map(escapeForShim)].join(' ');
      return {
        command: process.env.ComSpec || 'cmd.exe',
        args: ['/d', '/s', '/c', `"${line}"`],
        windowsVerbatimArguments: true,
      };
    }
  }
  return { command: 'claude.exe', args }; // reported as not found
}

// The lines npm writes before the command: for a program, and the ones it adds for a script.
const NPM_HEAD = 'goto start|:find_dp0|set dp0=%~dp0|exit /b|:start|setlocal|call :find_dp0';
const NPM_NODE = '|if exist "%dp0%\\node.exe" (|set "_prog=%dp0%\\node.exe"|) else (|set "_prog=node"'
  + '|set pathext=%pathext:;.js;=;%|)';
const NPM_PROGRAM = /^"%dp0%\\([^"%]+\.exe)"\s+%\*$/i;
const NPM_SCRIPT = /^endlocal & goto #_undefined_# 2>nul \|\| title %comspec% & "%_prog%"\s+"%dp0%\\([^"%]+\.[cm]?js)"\s+%\*$/i;
const ONE_COMMAND = /^@?(?:(?:"[^"%]*\\node\.exe"|node)\s+)?"(?:%~dp0\\?)?([^"%]+\.(?:exe|[cm]?js))"\s+%\*$/i;

/**
 * The .exe or script behind a .cmd that npm wrote, or that is one command (Scoop). Null for anything else, also when one
 * line differs: that line may set something Claude needs, so cmd.exe has to run it.
 */
function shimTarget(shim, directory) {
  const lines = readFileSync(shim, 'utf8').split(/\r?\n/).map((line) => line.trim())
    .filter((line) => line && !/^@?(?:echo off$|rem(?:\s|$)|::)/i.test(line));
  const command = lines.pop() ?? '';
  const shape = { '': ONE_COMMAND, [NPM_HEAD]: NPM_PROGRAM, [NPM_HEAD + NPM_NODE]: NPM_SCRIPT }[lines.join('|').toLowerCase()];
  const path = shape && command.match(shape)?.[1];
  const target = path && resolve(directory, path);
  return target && existsSync(target) ? target : null;
}

const CMD_META = /([()\][%!^"`<>&|;, *?])/g;

/** Quotes one argument for the program, then hides it from cmd.exe twice: it reads the line, and the .cmd's %* again. */
function escapeForShim(argument) {
  const quoted = `"${argument.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  return quoted.replace(CMD_META, '^$1').replace(CMD_META, '^$1');
}

export function runClaude(userArgs, options = {}) {
  let target;
  try {
    target = claudeCommand(buildClaudeArgs(userArgs));
  } catch (error) {
    console.error(`harvest-hosted: ${error.message}`);
    process.exit(2);
  }
  const pidDirectory = mkdtempSync(resolve(tmpdir(), 'harvest-channel-'));
  const pidFile = resolve(pidDirectory, 'claude.pid');
  const finish = (code) => {
    rmSync(pidDirectory, { recursive: true, force: true });
    process.exit(code);
  };
  const child = spawn(target.command, target.args, {
    // No cwd override: the point is that Claude opens the directory the user is standing in.
    stdio: 'inherit',
    // Tells this session's bridge that it hears channel events, so it connects at startup. Not a credential.
    env: { ...process.env, HARVEST_CHANNEL_SESSION: pidFile },
    shell: false,
    windowsVerbatimArguments: target.windowsVerbatimArguments,
    ...options,
  });
  if (child.pid) writeFileSync(pidFile, String(child.pid));

  child.on('error', (error) => {
    const detail = error?.code === 'ENOENT'
      ? 'Claude Code CLI was not found in PATH — install it from https://claude.com/claude-code'
      : String(error?.message || error);
    console.error(`harvest-hosted: ${detail}`);
    finish(127);
  });

  child.on('exit', (code, signal) => {
    // A signalled child is reported the way a shell reports it, so scripts wrapping this see the
    // same status they would have seen running Claude directly.
    if (signal) finish(128 + (typeof signal === 'number' ? signal : signalNumber(signal)));
    finish(code === null ? 1 : code);
  });

  return child;
}

function signalNumber(signal) {
  const known = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
  return known[signal] ?? 1;
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) runClaude(process.argv.slice(2));
