#!/usr/bin/env node

// SKILL.md and fork-brief.md describe one drill for the native Claude Code fork: the same messages on both sides,
// no way back to a second Claude process, nothing private. It never launches Claude.
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..', 'skills', 'harvest');
const skill = readFileSync(resolve(root, 'SKILL.md'), 'utf8').replaceAll('\r\n', '\n');
const brief = readFileSync(resolve(root, 'fork', 'fork-brief.md'), 'utf8').replaceAll('\r\n', '\n');
const drill = skill.match(/^## Join as a fork of your session \(default\)\n[\s\S]*?(?=^###? )/m)?.[0];
assert.ok(drill, 'SKILL.md has the fork drill, and it is the default');
assert.deepEqual(readdirSync(resolve(root, 'fork')), ['fork-brief.md'], 'the kit is one brief, no launcher');

const both = ['JOB j1 read', 'JOB j1 write', 'RESULT j1 ok', 'RESULT j1 failed', 'RESULT j1 cancelled', 'CANCEL j1',
  'NEWS now', 'NEWS when_idle', 'NEWS if_asked', 'STATE active', 'STATE waiting_room', 'STATE failed', 'FEEDBACK <id>',
  'ASK q1', 'ANSWER q1', 'ASK m1', 'ANSWER m1', '`UPDATE`', '`CONTEXT`', 'MEETING FINAL: <path>', '10 minutes after'];
for (const text of both) {
  assert.ok(drill.includes(text), `the drill lacks '${text}'`);
  assert.ok(brief.includes(text), `the brief lacks '${text}'`);
}
for (const text of ['subagent_type: "fork"', 'fork/fork-brief.md', '2.1.302', 'Codex', 'TaskStop', 'Read-only.',
  'Otherwise join in this session', 'paste into its prompt the message table']) assert.ok(drill.includes(text), `the drill lacks '${text}'`);
for (const text of ['READ ONLY', 'to: "main"', 'wait_secs: 50', 'wait_secs: 10', 'call `turn_ended` with `seen_seq`', 'raise_hand',
  'filler lines can echo back', '{"tool": "update_job"}', 'too_many_jobs', 'verbatim', 'leave_meeting',
  '## How to ask the owner a question', 'is NOT a yes']) assert.ok(brief.includes(text), `the brief lacks '${text}'`);
assert.doesNotMatch(brief, /__[A-Z_]+__/, 'unfilled placeholder');

// Agents never start another Claude process; the lean voice session is a command the user runs.
for (const [name, text] of [['SKILL.md', skill], ['fork-brief.md', brief]]) {
  assert.doesNotMatch(text, /claude (?:--bg|--resume|-r\b|stop|attach|logs)|claude\b[^\n`]* (?:-p|--print)\b|--fork-session|\btmux\b|codex exec|meet-start/, `${name} starts a second session`);
}
// Tokens, keys, private keys, emails, phone numbers, UUIDs, long hex, home paths.
assert.doesNotMatch(brief, /hvst_(?:live|dev)_[\w-]{8,}|sk-[\w-]{16,}|AKIA[0-9A-Z]{16}|gh[pousr]_\w{20,}|xox[abpr]-|-----BEGIN|[\w.%+-]+@[\w-]+\.[A-Za-z.]{2,}|\+\d[\d ()-]{8,}\d|\b[\da-f]{12,}\b|\/(?:Users|home)\/[A-Za-z]/,
  'private-looking text in the brief');
console.log('PASS fork drill and brief: native fork, one message contract, no launcher');
