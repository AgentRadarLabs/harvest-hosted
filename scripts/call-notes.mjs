import { createHash } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';

// HAR-692: mirror the owner's finished Harvest calls into one local folder, one Markdown file per call.
// Sync state (folder, cursor, which file holds which call and what we wrote) lives in its own private file,
// never in the credential config. A file the user edited is never overwritten, renamed or deleted.
export const CALL_NOTES_TOOL = 'get_call_notes';
export const NOTE_FILENAME = /^\d{4}-\d\d-\d\d-[\p{L}\p{N}-]+-[a-z0-9]{1,6}\.md$/u;
const CONFLICT_FILENAME = /^\d{4}-\d\d-\d\d-[\p{L}\p{N}-]+-[a-z0-9]{1,6}\.harvest-update\.md$/u;
const EVENT_ID = /^[a-f0-9]{24}$/;
const SHA = /^[a-f0-9]{64}$/;
const MAX_PAGES = 200;

/** Reasons after which polling stops until the user asks again: nothing will change by retrying. */
export const STOP_REASONS = new Set(['call_notes_unauthorized', 'call_notes_disabled', 'call_notes_access_off', 'tool_missing']);

export class CallNotesError extends Error {
  constructor(reason, message = `Harvest could not list call notes: ${reason}`) {
    super(message);
    this.reason = reason;
  }
}

export function statePath() {
  const config = process.env.HARVEST_CONFIG_PATH || resolve(homedir(), '.harvest-hosted', 'config.json');
  return join(dirname(config), 'call-notes.json');
}

export function readState(path = statePath()) {
  let raw;
  try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch { return { files: {} }; }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { files: {} };
  const state = { files: {} };
  if (typeof raw.available === 'boolean') state.available = raw.available;
  for (const key of ['folder', 'pending_folder']) if (typeof raw[key] === 'string' && isAbsolute(raw[key])) state[key] = raw[key];
  if (typeof raw.cursor === 'string' && raw.cursor.length <= 200) state.cursor = raw.cursor;
  // Every entry is re-checked: a bare file name of our own shape, never a path.
  for (const [id, entry] of Object.entries(raw.files && typeof raw.files === 'object' ? raw.files : {})) {
    if (!EVENT_ID.test(id) || !entry || typeof entry.file !== 'string' || !NOTE_FILENAME.test(entry.file)) continue;
    if (typeof entry.sha !== 'string' || (entry.sha && !SHA.test(entry.sha))) continue;
    const clean = { file: entry.file, sha: entry.sha };
    if (entry.conflict && typeof entry.conflict.file === 'string' && CONFLICT_FILENAME.test(entry.conflict.file)
      && typeof entry.conflict.sha === 'string' && SHA.test(entry.conflict.sha)) clean.conflict = { file: entry.conflict.file, sha: entry.conflict.sha };
    state.files[id] = clean;
  }
  return state;
}

export function writeState(state, path = statePath()) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 });
  try {
    renameSync(temporaryPath, path);
  } catch (error) {
    if (!existsSync(path)) throw error;
    rmSync(path, { force: true });
    renameSync(temporaryPath, path);
  }
  if (process.platform !== 'win32') chmodSync(path, 0o600);
}

/**
 * Pages through get_call_notes from the saved cursor. With `folder`, starts (or resumes) setting up that folder;
 * it becomes the saved folder only once one full sync into it succeeded. `fetchPage(arguments)` returns the tool
 * answer as an object. Throws CallNotesError; its `reason` tells the caller whether to stop polling.
 */
export async function syncCallNotes({ fetchPage, folder, path = statePath() }) {
  const state = readState(path);
  let target = state.folder;
  if (folder !== undefined) {
    if (typeof folder !== 'string' || !folder.trim()) throw new CallNotesError('invalid_folder', 'folder must be a non-empty path');
    target = resolve(expandHome(folder.trim()));
    // A new folder starts over (every earlier call is copied in); auto-sync uses it only once a full sync worked.
    // The same pending folder again resumes an interrupted first sync.
    if (target !== state.folder && target !== state.pending_folder) {
      delete state.folder;
      Object.assign(state, { pending_folder: target, cursor: undefined, files: {} });
      // Kept even when the first page fails (e.g. access still off): the retry without folder resumes it.
      writeState(state, path);
    }
  } else if (!target && state.pending_folder) {
    target = state.pending_folder;
  }
  if (!target) {
    return { status: 'no_folder', hint: 'Ask the user which folder their call notes should go to (not inside a git repo), then call sync_call_notes with folder.' };
  }
  mkdirSync(target, { recursive: true });
  const counts = { written: 0, unchanged: 0, removed: 0, conflicts: 0, kept_edited: 0, skipped: 0 };
  let cursor = state.cursor ?? null;
  for (let pages = 0; pages < MAX_PAGES; pages += 1) {
    const page = await fetchPage({ ...(cursor ? { cursor } : {}), include_transcript: true, limit: 10 });
    if (page?.status !== 'ok' || !Array.isArray(page.notes)) throw new CallNotesError(page?.reason ?? 'unexpected_answer');
    for (const note of page.notes) applyNote(target, state.files, note, counts);
    cursor = typeof page.next_cursor === 'string' ? page.next_cursor : cursor;
    // Saved after every page: an interrupted sync resumes where it stopped.
    state.cursor = cursor ?? undefined;
    writeState(state, path);
    if (!page.has_more) break;
  }
  if (state.pending_folder === target) {
    state.folder = target;
    delete state.pending_folder;
  }
  writeState(state, path);
  return {
    status: 'ok', folder: target, ...counts, calls_in_folder: Object.keys(state.files).length,
    ...(insideGitRepo(target) ? { warning: 'This folder is inside a git repository: call transcripts are private, do not commit them.' } : {}),
  };
}

function applyNote(folder, files, note, counts) {
  if (!note || typeof note.id !== 'string' || !EVENT_ID.test(note.id)) { counts.skipped += 1; return; }
  const entry = files[note.id];
  if (note.deleted === true) {
    if (entry) {
      const kept = removeIfOurs(folder, entry.file, entry.sha) === 'kept';
      if (entry.conflict) removeIfOurs(folder, entry.conflict.file, entry.conflict.sha);
      if (kept) counts.kept_edited += 1; else counts.removed += 1;
      delete files[note.id];
    }
    return;
  }
  if (typeof note.markdown !== 'string' || typeof note.filename !== 'string' || !NOTE_FILENAME.test(note.filename)) {
    counts.skipped += 1;
    return;
  }
  const sha = hash(note.markdown);
  let current = entry;
  if (current && current.file !== note.filename) {
    // Title changed: move only a file nobody edited; an edited one stays as the user's own.
    if (removeIfOurs(folder, current.file, current.sha) === 'kept') counts.kept_edited += 1;
    if (current.conflict) removeIfOurs(folder, current.conflict.file, current.conflict.sha);
    current = undefined;
  }
  const outcome = writeIfOurs(folder, note.filename, note.markdown, sha, current?.sha);
  if (outcome === 'unchanged') { counts.unchanged += 1; files[note.id] = { file: note.filename, sha }; return; }
  if (outcome === 'not_a_file') { counts.skipped += 1; if (current) files[note.id] = current; return; }
  if (outcome === 'written') {
    counts.written += 1;
    files[note.id] = { file: note.filename, sha };
    if (current?.conflict) removeIfOurs(folder, current.conflict.file, current.conflict.sha);
    return;
  }
  // The user edited the note, or the name belongs to a file we never wrote: the update goes next to it.
  const conflictFile = note.filename.replace(/\.md$/, '.harvest-update.md');
  const conflictOutcome = writeIfOurs(folder, conflictFile, note.markdown, sha, current?.conflict?.sha);
  files[note.id] = { file: note.filename, sha: current?.sha ?? '' };
  if (conflictOutcome === 'written' || conflictOutcome === 'unchanged') {
    files[note.id].conflict = { file: conflictFile, sha };
    counts.conflicts += 1;
  } else {
    if (current?.conflict) files[note.id].conflict = current.conflict;
    counts.skipped += 1;
  }
}

/** Writes `name` when it is absent, already holds this text, or still holds exactly what we wrote (`ourSha`). */
function writeIfOurs(folder, name, text, sha, ourSha) {
  const target = join(folder, name);
  const stat = lstatOrNull(target);
  if (stat && !stat.isFile()) return 'not_a_file'; // never follow or replace a symlink or directory
  if (stat) {
    const existing = hash(readFileSync(target));
    if (existing === sha) return 'unchanged';
    if (!ourSha || existing !== ourSha) return 'refused';
  }
  const temporary = join(folder, `.${name}.${process.pid}.tmp`);
  writeFileSync(temporary, text, { flag: 'wx' });
  try {
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return 'written';
}

function removeIfOurs(folder, name, ourSha) {
  const target = join(folder, name);
  const stat = lstatOrNull(target);
  if (!stat) return 'gone';
  if (!stat.isFile() || !ourSha || hash(readFileSync(target)) !== ourSha) return 'kept';
  rmSync(target);
  return 'removed';
}

function lstatOrNull(target) {
  try { return lstatSync(target); } catch (error) { if (error?.code === 'ENOENT') return null; throw error; }
}

function hash(value) {
  return createHash('sha256').update(value).digest('hex');
}

function insideGitRepo(folder) {
  for (let current = folder; ; current = dirname(current)) {
    if (existsSync(join(current, '.git'))) return true;
    if (dirname(current) === current) return false;
  }
}

function expandHome(value) {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2));
  return isAbsolute(value) ? value : resolve(value);
}
