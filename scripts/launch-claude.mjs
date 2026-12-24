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
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';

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

export function claudeCommand(platform = process.platform) {
  return platform === 'win32' ? 'claude.cmd' : 'claude';
}

export function runClaude(userArgs, options = {}) {
  const command = claudeCommand();
  let args;
  try {
    args = buildClaudeArgs(userArgs);
  } catch (error) {
    console.error(`harvest-hosted: ${error.message}`);
    process.exit(2);
  }
  const child = spawn(command, args, {
    // No cwd override: the point is that Claude opens the directory the user is standing in.
    stdio: 'inherit',
    // Tells the bridge that this session hears channel events, so it connects at startup. Not a credential.
    env: { ...process.env, HARVEST_CHANNEL_SESSION: '1' },
    shell: false,
    ...options,
  });

  child.on('error', (error) => {
    const detail = error?.code === 'ENOENT'
      ? 'Claude Code CLI was not found in PATH — install it from https://claude.com/claude-code'
      : String(error?.message || error);
    console.error(`harvest-hosted: ${detail}`);
    process.exit(127);
  });

  child.on('exit', (code, signal) => {
    // A signalled child is reported the way a shell reports it, so scripts wrapping this see the
    // same status they would have seen running Claude directly.
    if (signal) process.exit(128 + (typeof signal === 'number' ? signal : signalNumber(signal)));
    process.exit(code === null ? 1 : code);
  });

  return child;
}

function signalNumber(signal) {
  const known = { SIGHUP: 1, SIGINT: 2, SIGQUIT: 3, SIGKILL: 9, SIGTERM: 15 };
  return known[signal] ?? 1;
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) runClaude(process.argv.slice(2));
