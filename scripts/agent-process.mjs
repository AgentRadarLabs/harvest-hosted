// Runs the user's agent command for `harvest meet`. The meeting text reaches it only on stdin, never in the command line:
// anybody in the call can say anything, and a shell would run it.

import { spawn, spawnSync } from 'node:child_process';
import { createInterface } from 'node:readline';

const STDERR_TAIL = 600;
// A child of the agent can outlive it and keep its output open, so the end of the output is not waited for longer.
const OUTPUT_GRACE_MS = 1_000;

/** One run per turn: the prompt on stdin, the whole stdout is the reply. Rejects on a failure, a timeout and an abort. */
export function runOnce(command, prompt, { timeoutMs, signal }) {
  return new Promise((done, reject) => {
    const child = start(command);
    let out = '';
    let errors = '';
    let stopped;
    let settled = false;
    const stop = (reason) => { stopped ??= reason; killTree(child); setTimeout(settle, OUTPUT_GRACE_MS, null); };
    const onAbort = () => stop(signal.reason);
    const timer = setTimeout(() => stop(new Error(`the agent did not answer in ${timeoutMs / 1000} s`)), timeoutMs);
    const settle = (code, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
      release(child);
      if (stopped ?? error) reject(stopped ?? error);
      else if (code !== 0) reject(new Error(`the agent exited with ${code}: ${errors.trim() || out.trim().slice(-STDERR_TAIL)}`));
      else done(out);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    child.stdout.setEncoding('utf8').on('data', (text) => { out += text; });
    child.stderr.setEncoding('utf8').on('data', (text) => { errors = (errors + text).slice(-STDERR_TAIL); });
    child.once('error', (error) => settle(null, error));
    child.once('exit', (code) => setTimeout(settle, OUTPUT_GRACE_MS, code));
    child.once('close', (code) => settle(code));
    child.stdin.end(prompt);
    if (signal.aborted) onAbort();
  });
}

/** One process for the whole call: JSON lines in, JSON lines (or plain text to say) out. */
export function runJsonl(command, { onLine, onExit }) {
  const child = start(command);
  child.stderr.pipe(process.stderr, { end: false });
  createInterface({ input: child.stdout }).on('line', (line) => { if (line.trim()) onLine(parseLine(line)); });
  let over = false;
  const exit = (reason) => { if (!over) { over = true; killTree(child); release(child); onExit(reason); } };
  child.once('error', (error) => exit(error.message));
  child.once('exit', (code) => setTimeout(exit, OUTPUT_GRACE_MS, `exit code ${code}`));
  child.once('close', (code) => exit(`exit code ${code}`));
  return {
    send: (event) => { if (!over) child.stdin.write(`${JSON.stringify(event)}\n`); },
    stop: () => { over = true; killTree(child); release(child); },
  };
}

function parseLine(line) {
  try {
    const value = JSON.parse(line);
    if (value && typeof value === 'object') return value;
  } catch { /* plain text */ }
  return { type: 'say', text: line };
}

/** Reads the reply of a one-run agent: text to say, `CHAT: ...` lines, and the lone words PASS and LEAVE. */
export function parseReply(output) {
  const reply = { say: '', chat: [], leave: false };
  const spoken = [];
  // eslint-disable-next-line no-control-regex
  const text = output.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/<think(?:ing)?>[\s\S]*?<\/think(?:ing)?>/gi, '');
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    const chat = /^CHAT:\s*(.+)$/.exec(line);
    if (chat) reply.chat.push(chat[1]);
    else if (/^LEAVE\.?$/.test(line)) reply.leave = true;
    else if (line && !/^PASS\.?$/.test(line)) spoken.push(line.replace(/^(?:#{1,6}|[-*•])\s+/, '').replace(/\*\*|__|`/g, ''));
  }
  // Models like to give the reason first ("Nothing to answer. PASS"): that is still silence.
  reply.say = /(?:^|\s)PASS\.?$/.test(spoken.at(-1) ?? '') ? '' : spoken.join(' ');
  return reply;
}

function start(command) {
  const { HARVEST_TOKEN: _secret, ...env } = process.env; // an agent that reads the room must not be able to say the key
  const child = spawn(command, { shell: true, env, stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32', windowsHide: true });
  child.stdin.on('error', () => {}); // an agent that never reads its input
  return child;
}

/** The command runs in a shell, so stopping only the shell would leave the agent itself running. */
function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') { if (child.exitCode === null) spawnSync('taskkill', ['/T', '/F', '/PID', String(child.pid)], { stdio: 'ignore', windowsHide: true }); }
  // The group, also when the shell itself has ended: its children may still run.
  else try { process.kill(-child.pid, 'SIGKILL'); } catch { /* all have ended */ }
}

/** Output that somebody still holds open must not keep this process alive. */
function release(child) {
  for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
}
