// The Harvest meeting API as the CLI uses it: plain HTTPS requests, so it needs no MCP client and no push channel.
// The gateway keeps one session per key, so separate processes (`harvest say`, `harvest events`) drive the same call.

import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const DEFAULT_API = 'https://gateway.tryharvest.ai/v1';
const REQUEST_TIMEOUT_MS = 100_000; // longer than a line takes to play, and than the longest wait (50 s)
const JOIN_POLL_MS = 3_000;
const JOIN_MAX_MS = 20 * 60_000; // a waiting room or a queue can hold the agent; the server ends its own wait sooner
const JOIN_FAILED = new Set(['rejected', 'bot_blocked', 'admission_timeout', 'join_failed', 'disconnected', 'cancelled', 'failed', 'not_admitted']);
const RETRY_BASE_MS = 1_000;
const RETRY_MAX_MS = 20_000;
const GIVE_UP_MS = 5 * 60_000;
// A gateway restart can answer no_active_session for a moment while it takes the running bodies back.
// no_session: the call is over and its slot is free again. After a 5xx, no answer, or with session_replaced it can also mean
// that Harvest lost track of a bot that is still in the room, so then it is not taken for the end.
const ENDED = new Set(['no_active_session', 'no_session']);
const ENDED_ANSWERS = 3;
const LOST_AFTER_MS = 30_000;
const LOST = 'Harvest lost its connection to the bot, which may still be in the call. Look there before you join again';
const ENDED_RETRY_MS = 2_000;
// A wait that comes back empty at once was not held (an older server): do not ask in a tight loop.
const EMPTY_WAIT_MS = 1_000;
const LEAVE_GIVE_UP_MS = 60_000;
// The gateway refuses a speak over 280 characters.
const MAX_SPEAK_CHARS = 270;
const MAX_RETRY_AFTER_MS = 5_000;
const RENAME_TRIES = 5;
const RENAME_RETRY_MS = 20;
const NOT_HEARD = new Set(['failed', 'rejected']);

const statePath = () => resolve(dirname(configPath()), 'meeting.json');

/** A refusal the user must read (a bad key, no minutes left, no free bot): retrying does not help. */
export class HarvestError extends Error {}

export class MeetingApi {
  constructor({ api = process.env.HARVEST_API_URL || DEFAULT_API, version, meeting = {} }) {
    this.api = httpsOnly(api);
    this.token = readToken();
    this.client = `harvest-cli/${version}`;
    this.meeting = meeting; // { session_id, url, started, after, unsure: see watched(), ended, lost }
  }

  /** The meeting an earlier `join` or `meet` saved for this user. */
  static saved(options) {
    let meeting;
    try { meeting = JSON.parse(readFileSync(statePath(), 'utf8')); } catch { throw new HarvestError('No meeting. Run `harvest join <meeting link>` first.'); }
    return new MeetingApi({ ...options, api: options.api ?? meeting.api, meeting });
  }

  /** The saved meeting, while it is still this one: another command may have left it or joined the next one. */
  stored() {
    try {
      const saved = JSON.parse(readFileSync(statePath(), 'utf8'));
      return saved.started === this.meeting.started ? saved : undefined;
    } catch { return undefined; }
  }

  /** Changes these fields only: another command may have moved the others meanwhile. */
  update(fields) {
    Object.assign(this.meeting, fields);
    const saved = this.stored();
    if (saved) writeState({ ...saved, ...fields });
  }

  /** The events up to here were handed on. */
  save() {
    this.update({ after: this.meeting.after });
  }

  /** { ok, status, body }. A network failure is status 0. */
  async request(method, path, body, signal) {
    const signals = [AbortSignal.timeout(REQUEST_TIMEOUT_MS), ...(signal ? [signal] : [])];
    try {
      const response = await fetch(this.api + path, {
        method,
        headers: { Authorization: `Bearer ${this.token}`, 'Content-Type': 'application/json', 'X-Harvest-Client': this.client },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal: AbortSignal.any ? AbortSignal.any(signals) : signals.at(-1),
      });
      const parsed = await response.json().catch(() => ({}));
      if (response.status === 401) throw new HarvestError('Harvest refused the key. Register again: `harvest register device-start --email <owner email>`.');
      return { ok: response.ok, status: response.status, body: parsed ?? {}, retryAfter: Number(response.headers.get('retry-after')) || 0 };
    } catch (error) {
      if (error instanceof HarvestError || signal?.aborted) throw error;
      return { ok: false, status: 0, body: { reason: `network: ${error.cause?.code ?? error.message}` }, retryAfter: 0 };
    }
  }

  /**
   * A request about the saved call. After a restart of the API Harvest no longer knows that this caller holds the call and
   * answers slot_busy; joining the same link takes the running bot back, it does not send a second one.
   */
  async callRequest(method, path, body, signal) {
    const answer = await this.watched(method, path(), body, signal);
    if (answer.body.reason !== 'slot_busy') return answer;
    const back = await this.watched('POST', '/bots', { meet_url: this.meeting.url }, signal);
    if (isPassing(back)) return back;
    if (!back.ok || !back.body.bot_id) return answer;
    // A join that waited in the queue had a queue id until now.
    if (back.body.bot_id !== this.meeting.session_id) this.update({ session_id: back.body.bot_id });
    return this.watched(method, path(), body, signal);
  }

  /**
   * A request that keeps `unsure`: when Harvest last may have lost track of the bot. Only a success that was asked for
   * after that shows that the bot is still known.
   */
  async watched(method, path, body, signal) {
    const asked = Date.now();
    const answer = await this.request(method, path, body, signal);
    if (answer.status === 0 || answer.status >= 500 || answer.body.session_replaced === true) this.update({ unsure: Date.now() });
    else if (answer.ok && this.unsure() && asked > this.unsure()) this.update({ unsure: 0 });
    return answer;
  }

  /** Another command of the same call may have seen it. */
  unsure() {
    return Math.max(this.meeting.unsure ?? 0, this.stored()?.unsure ?? 0);
  }

  /** Counts an answer that says there is no call: 'ended', 'lost' (while unsure, for half a minute), or undefined: ask again. */
  overAfter(seen, { reason, retry_after_s: joining }) {
    seen.count = (seen.count ?? 0) + 1;
    seen.since ??= Date.now();
    // With retry_after_s the bot of this key is still joining, on another connection.
    if (reason === 'no_session' && (joining || this.unsure())) return Date.now() - seen.since >= LOST_AFTER_MS ? 'lost' : undefined;
    return seen.count >= ENDED_ANSWERS ? 'ended' : undefined;
  }

  action(name, body = {}) {
    return this.callRequest('POST', () => `/sessions/${this.meeting.session_id}/${name}`, body);
  }

  /** Joins and waits until the agent is in the call. Returns true when its bot was in this call already. */
  async join(url, { name, context, language }, { onState = () => {}, signal } = {}) {
    const created = await this.request('POST', '/bots', { meet_url: url, ...(name ? { bot_name: name } : {}),
      ...(context ? { context } : {}), ...(language ? { language } : {}) });
    const id = created.body.bot_id;
    if (!created.ok || !id) throw new HarvestError(`Could not join: ${explain(created)}`);
    const started = Date.now();
    this.meeting = { session_id: id, url, started, after: 0 };
    writeState({ ...this.meeting, api: this.api });
    let gone = {};
    for (let last = ''; ;) {
      if (signal?.aborted) throw signal.reason;
      if (Date.now() - started > JOIN_MAX_MS) throw new HarvestError(`Could not join: still ${last || 'no answer'} after 20 minutes`);
      const answer = await this.callRequest('GET', () => `/bots/${this.meeting.session_id}`, undefined, signal);
      const state = answer.body.state ?? '';
      if (state && state !== last) onState(state);
      if (state === 'active') return created.body.status === 'already_exists';
      if (JOIN_FAILED.has(state)) throw new HarvestError(`Could not join: ${state}${answer.body.reason ? ` (${answer.body.reason})` : ''}`);
      // slot_busy here: the bot is still joining, and only a running one can be taken back. Ask on.
      if (ENDED.has(answer.body.reason)) {
        const over = answer.body.retry_after_s ? undefined : this.overAfter(gone, answer.body);
        if (over === 'lost') { this.meeting.lost = true; throw new HarvestError(LOST); }
        if (over) { this.update({ ended: true }); throw new HarvestError('Could not join: the call ended'); }
      } else if (answer.ok) gone = {};
      last = state || last;
      await delay(JOIN_POLL_MS);
    }
  }

  /**
   * The events after the saved cursor. `wait` seconds holds the request until somebody talks to the agent; asking
   * without it does not count as listening, so the room keeps waiting for the answer that is being worked on.
   * Keeps trying through an outage: events stay on the server for 5 minutes. `ended` is set once the call is over.
   */
  async events(wait = 0, signal) {
    const started = Date.now();
    let missed = false;
    const gone = {};
    for (let failures = 0; ;) {
      const asked = Date.now();
      const answer = await this.callRequest('GET', () => `/sessions/${this.meeting.session_id}/events?after_event_id=${this.meeting.after ?? 0}`
        + (wait ? `&wait=${wait}&wake=addressed` : ''), undefined, signal);
      if (answer.ok) {
        const { events = [], next_event_id: next, cursor_expired: expired } = answer.body;
        missed ||= expired === true;
        const restarted = next < (this.meeting.after ?? 0);
        this.meeting.after = restarted ? 0 : next;
        // Harvest restarted and its event ids began again: what was said since then is below the old cursor.
        if (restarted) continue;
        if (wait && !events.length && Date.now() - asked < EMPTY_WAIT_MS) await delay(EMPTY_WAIT_MS, undefined, { signal });
        return { events: events.map(simpleEvent).filter(Boolean), missed };
      }
      if (answer.body.error === 'unknown_action') throw new HarvestError('This Harvest server is too old for the CLI: it has no events route.');
      if (ENDED.has(answer.body.reason)) {
        const over = this.overAfter(gone, answer.body);
        if (over === 'lost') { this.meeting.lost = true; throw new HarvestError(LOST); }
        if (over) { this.update({ ended: true }); return { events: [], missed: false, ended: true }; }
        await delay(ENDED_RETRY_MS, undefined, { signal });
        continue;
      }
      if (!isPassing(answer)) throw new HarvestError(`Lost the meeting: ${explain(answer)}`);
      if (Date.now() - started > GIVE_UP_MS) throw new HarvestError(`Harvest did not answer for 5 minutes: ${explain(answer)}`);
      await delay(answer.retryAfter * 1000 || Math.min(RETRY_BASE_MS * 2 ** failures, RETRY_MAX_MS), undefined, { signal });
      failures += 1;
    }
  }

  /**
   * Says `text`, in parts of at most MAX_SPEAK_CHARS, and returns after it was heard. Stops at the first part that was
   * refused or cut off: the rest would answer an old line. `heard` is what the room got.
   */
  async say(text, replyTo) {
    const heard = [];
    for (const part of speakParts(text)) {
      const body = { text: part, ...(replyTo ? { reply_to_segment_id: replyTo } : {}) };
      let answer = await this.action('speak', body);
      const retryMs = answer.body.retry_after_ms ?? answer.retryAfter * 1000;
      if (!answer.ok && retryMs && retryMs <= MAX_RETRY_AFTER_MS) {
        await delay(retryMs);
        answer = await this.action('speak', body);
      }
      const { status, reason, interruption } = answer.body;
      if (reason === 'quiet_mode_sent_as_chat') { heard.push(part); continue; }
      if (!answer.ok || NOT_HEARD.has(status)) {
        return { status: heard.length ? 'cut_off' : 'not_heard', reason: reason ?? explain(answer), heard: heard.join(' ') };
      }
      heard.push(part);
      if (interruption || status === 'interrupted') return { status: 'cut_off', reason: 'interrupted', heard: heard.join(' ') };
    }
    return { status: 'heard', heard: heard.join(' ') };
  }

  async chat(text) {
    const answer = await this.action('chat', { text });
    return answer.ok ? { status: 'sent' } : { status: 'not_sent', reason: explain(answer) };
  }

  /** Nothing to say to the last line: the waiting sounds stop. */
  async pass() {
    const answer = await this.action('pass');
    return answer.ok ? { status: 'passed' } : { status: 'failed', reason: explain(answer) };
  }

  /** Tries for a minute: a bot that stays behind sits in the call without its agent. */
  async leave() {
    const started = Date.now();
    const gone = {};
    for (let failures = 0; ; failures += 1) {
      const answer = await this.callRequest('DELETE', () => `/bots/${this.meeting.session_id}`);
      if (answer.ok) break;
      if (ENDED.has(answer.body.reason)) {
        const over = this.meeting.ended ? 'ended' : this.meeting.lost ? 'lost' : this.overAfter(gone, answer.body);
        if (over === 'lost') return { status: 'failed', reason: LOST };
        if (over) break;
        await delay(ENDED_RETRY_MS);
        continue;
      }
      const wait = answer.retryAfter * 1000 || Math.min(RETRY_BASE_MS * 2 ** failures, RETRY_MAX_MS);
      if (!isPassing(answer) || Date.now() - started + wait > LEAVE_GIVE_UP_MS) return { status: 'failed', reason: explain(answer) };
      await delay(wait);
    }
    if (this.stored()) rmSync(statePath(), { force: true });
    return { status: 'left' };
  }
}

/** One durable gateway event as an agent needs it; null for one it can do nothing with. */
export function simpleEvent({ event, payload = {} }) {
  if (event === 'transcript_final') {
    if (payload.is_self) return null;
    return { type: 'speech', speaker: payload.speaker ?? 'Someone', text: payload.text, for_you: payload.addressed !== false && !payload.stop_only,
      ...(payload.stop_only ? { stop: true } : {}), ...(payload.segment_id ? { id: payload.segment_id } : {}) };
  }
  if (event === 'chat_received') return { type: 'chat', participant: payload.participant_id, text: payload.text, for_you: true };
  if (event === 'participant_joined' || event === 'participant_left') {
    return payload.is_self ? null : { type: event === 'participant_joined' ? 'joined' : 'left', name: payload.name, participant: payload.participant_id };
  }
  if (event === 'participant_command') return { type: 'command', action: payload.action, text: payload.text };
  return null;
}

/** Splits at sentence ends, and inside a sentence only when it alone is too long. */
export function speakParts(text, max = MAX_SPEAK_CHARS) {
  const parts = [];
  let current = '';
  for (let sentence of text.replace(/\s+/g, ' ').trim().match(/.+?(?:[.!?…。！？]+(?=\s|$)|$)\s*/gu) ?? []) {
    if (current && (current + sentence).trimEnd().length > max) { parts.push(current.trim()); current = ''; }
    while (sentence.trimEnd().length > max) {
      const space = sentence.lastIndexOf(' ', max);
      const cut = space > 0 ? space : max;
      parts.push(sentence.slice(0, cut).trim());
      sentence = sentence.slice(cut).trimStart();
    }
    current += sentence;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

/** No answer, too many requests or an outage: the same request can work later. */
function isPassing({ status }) {
  return status === 0 || status === 429 || status >= 500;
}

/** Whole or not at all: a command that reads it meanwhile must not find half a file. */
function writeState(state) {
  const path = statePath();
  const temp = `${path}.${process.pid}.tmp`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(temp, `${JSON.stringify(state)}\n`, { mode: 0o600 });
  for (let tries = 1; ; tries += 1) {
    try { renameSync(temp, path); return; } catch (error) {
      // Windows refuses it while another process has the file open.
      if (tries === RENAME_TRIES || !['EPERM', 'EACCES', 'EBUSY'].includes(error.code)) { rmSync(temp, { force: true }); throw error; }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, RENAME_RETRY_MS);
    }
  }
}

function explain({ status, body }) {
  return body.message ?? body.guidance ?? body.reason ?? body.detail ?? body.error?.code ?? body.error ?? `HTTP ${status}`;
}

function configPath() {
  return process.env.HARVEST_CONFIG_PATH || resolve(homedir(), '.harvest-hosted', 'config.json');
}

function readToken() {
  let token = process.env.HARVEST_TOKEN?.trim();
  if (!token) try { token = JSON.parse(readFileSync(configPath(), 'utf8')).token; } catch { /* reported below */ }
  if (!/^hvst_live_[A-Za-z0-9_-]{43}$/.test(token ?? '')) {
    throw new HarvestError('No Harvest key. Run `harvest register device-start --email <owner email>`, let the owner click Approve in the email, '
      + 'then run `harvest register device-wait`.');
  }
  return token;
}

function httpsOnly(value) {
  let url;
  try { url = new URL(value); } catch { throw new HarvestError('The Harvest API URL is invalid'); }
  const loopback = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !(loopback && url.protocol === 'http:')) throw new HarvestError('The Harvest API URL must use HTTPS');
  return value.replace(/\/+$/, '');
}
