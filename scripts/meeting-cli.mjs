// The `harvest` meeting commands. See HELP.

import { readFileSync } from 'node:fs';
import { HarvestError, MeetingApi } from './meeting-api.mjs';
import { MeetingLoop } from './meeting-loop.mjs';

const HELP = `Put any command line agent into a Google Meet, Zoom or Microsoft Teams call.

  harvest meet <meeting link> --agent "<command>"   run the whole call; the command answers each turn
      Each turn starts the command with the call on stdin; what it prints is spoken.
      --jsonl          start the command once; events in and actions out are JSON lines
      --timeout SEC    longest time for one answer (default 90)

  For an agent that runs shell commands itself:
  harvest join <meeting link>    join; returns when the agent is in the call
  harvest events [--wait SEC]    what happened since the last call, one JSON object per line (wait: 0-50, default 50)
  harvest say <text>             speak; returns when it was heard, or why not ("-" reads stdin)
  harvest chat <text>            post in the meeting chat ("-" reads stdin)
  harvest pass                   no answer to the last line
  harvest leave                  leave the call

  harvest bug <title>            report a problem to Harvest; prints report_id, the ticket id
  harvest idea <title>           ask Harvest for a feature; prints report_id
      --details TEXT   what happened or what you need ("-" reads stdin; default: the title)

  meet and join: --name NAME  --context TEXT  --language CODE (en or ru)
  harvest register device-start --email ADDRESS, then: harvest register device-wait   get a key

  Agents: "codex exec --skip-git-repo-check -"   "claude -p"   "gemini"   "ollama run llama3.2"   "llm"`;

const VALUE_FLAGS = new Set(['agent', 'timeout', 'wait', 'name', 'context', 'language', 'details', 'api']);
const COMMANDS = { meet, join, events, say, chat, pass, leave, bug: report('bug'), idea: report('feature_request') };

export async function runMeetingCommand([command, ...args]) {
  try {
    if (command === 'help' || args.includes('--help')) { console.log(HELP); return; }
    if (!Object.hasOwn(COMMANDS, command)) throw new HarvestError(`unknown command ${command}; see harvest help`);
    const options = parse(args);
    options.version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
    process.exitCode = await COMMANDS[command](options);
  } catch (error) {
    if (!(error instanceof HarvestError)) throw error;
    console.error(`harvest: ${error.message}`);
    process.exitCode = 1;
  }
}

async function meet(options) {
  if (!options.agent) throw new HarvestError('meet needs --agent "<command>"');
  const timeoutMs = seconds(options.timeout ?? '90', 'timeout', 1, 600) * 1000;
  const api = new MeetingApi(options);
  const loop = new MeetingLoop(api, { ...options, command: options.agent, timeoutMs, log });
  const interrupted = new AbortController();
  for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {}); // a closed terminal must not stop the leave
  let left = true;
  for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(name, () => { interrupted.abort(new HarvestError('stopped')); loop.finish('stopped'); });
  try {
    const alreadyIn = await api.join(link(options), options, { onState: showState, signal: interrupted.signal });
    log(await loop.follow(alreadyIn));
  } finally {
    // Also after an error: a bot without its agent must not stay in the call.
    if (api.meeting.session_id) {
      const { status, reason } = await api.leave();
      left = status === 'left';
      log(left ? status : `could not leave, the bot may still be in the call: ${reason}. Run: harvest leave`);
    }
  }
  return left && loop.reason !== 'the agent stopped too often' ? 0 : 1;
}

async function join(options) {
  const api = new MeetingApi(options);
  await api.join(link(options), options, { onState: showState });
  return print({ status: 'in_the_call' });
}

async function events(options) {
  const api = MeetingApi.saved(options);
  const until = Date.now() + seconds(options.wait ?? '50', 'wait', 0, 50) * 1000;
  for (;;) {
    const left = Math.ceil((until - Date.now()) / 1000);
    const page = await api.events(Math.max(0, left));
    api.save();
    if (page.missed) print({ type: 'missed', text: 'A part of the call is missing here.' });
    page.events.forEach(print);
    if (page.ended) return print({ type: 'ended' });
    if (page.events.length || left <= 0) return 0;
  }
}

async function say(options) {
  const result = await MeetingApi.saved(options).say(text(options));
  print(result);
  return result.status === 'heard' ? 0 : 1;
}

async function chat(options) {
  const result = await MeetingApi.saved(options).chat(text(options));
  print(result);
  return result.status === 'sent' ? 0 : 1;
}

async function pass(options) {
  return print(await MeetingApi.saved(options).pass());
}

async function leave(options) {
  const result = await MeetingApi.saved(options).leave();
  print(result);
  return result.status === 'left' ? 0 : 1;
}

function report(type) {
  return async (options) => {
    const title = text(options);
    const description = options.details === '-' ? readFileSync(0, 'utf8').trim() : options.details;
    const result = await new MeetingApi(options).report({ type, title, description: description || title });
    print(result);
    return result.status === 'received' ? 0 : 1;
  };
}

function parse(args) {
  const options = { words: [] };
  for (let index = 0; index < args.length; index += 1) {
    const flag = /^--([a-z]+)$/.exec(args[index])?.[1];
    if (!flag) options.words.push(args[index]);
    else if (flag === 'jsonl') options.jsonl = true;
    else if (!VALUE_FLAGS.has(flag)) throw new HarvestError(`unknown option --${flag}; see harvest help`);
    else if (args[index + 1] === undefined) throw new HarvestError(`--${flag} needs a value`);
    else options[flag] = args[index += 1];
  }
  return options;
}

function link({ words }) {
  if (words.length !== 1 || !/^https:\/\//.test(words[0])) throw new HarvestError('give one meeting link that starts with https://');
  return words[0];
}

function text({ words }) {
  const value = (words.length === 1 && words[0] === '-' ? readFileSync(0, 'utf8') : words.join(' ')).trim();
  if (!value) throw new HarvestError('nothing to send');
  return value;
}

function seconds(value, name, min, max) {
  const number = Number(value);
  if (!Number.isInteger(number) || number < min || number > max) throw new HarvestError(`--${name} takes ${min} to ${max} seconds`);
  return number;
}

function showState(state) {
  log(state === 'waiting_room' ? 'waiting_room: ask the host to admit the agent' : state);
}

function print(value) {
  console.log(JSON.stringify(value));
  return 0;
}

function log(message) {
  process.stderr.write(`harvest: ${message}\n`);
}
