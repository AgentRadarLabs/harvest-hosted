import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';

// HAR-692: mirror the owner's finished Harvest calls into one local folder, one Markdown file per call.
// The folder, the cursor and which file belongs to which call live in the private client config.
export const CALL_NOTES_TOOL = 'get_call_notes';
const MAX_PAGES = 200;

export function configPath() {
  return process.env.HARVEST_CONFIG_PATH || resolve(homedir(), '.harvest-hosted', 'config.json');
}

export function savedNotesFolder(path = configPath()) {
  const folder = readConfig(path).call_notes?.folder;
  return typeof folder === 'string' && folder ? folder : null;
}

/**
 * Sets the folder when one is given (a new folder starts over, so every earlier call is copied in),
 * then pages through get_call_notes from the saved cursor. A file is written only when its text changed;
 * when a call's title changes, the old file this sync wrote for it is removed.
 * `fetchPage(arguments)` calls the Harvest tool and returns its structured result.
 */
export async function syncCallNotes({ fetchPage, folder, path = configPath() }) {
  let state = readConfig(path).call_notes ?? {};
  if (folder !== undefined) {
    if (typeof folder !== 'string' || !folder.trim()) throw new Error('folder must be a non-empty path');
    const target = resolve(expandHome(folder.trim()));
    if (target !== state.folder) state = { folder: target, cursor: null, files: {} };
    mkdirSync(target, { recursive: true });
    saveState(path, state);
  }
  if (!state.folder) {
    return { status: 'no_folder', hint: 'Ask the user which folder their call notes should go to, then call sync_call_notes with folder.' };
  }
  mkdirSync(state.folder, { recursive: true });
  const files = { ...(state.files ?? {}) };
  let cursor = state.cursor ?? null;
  let written = 0;
  let unchanged = 0;
  for (let pages = 0; pages < MAX_PAGES; pages += 1) {
    const page = await fetchPage(cursor ? { cursor } : {});
    if (page?.status !== 'ok' || !Array.isArray(page.notes)) {
      throw new Error(`Harvest could not list call notes: ${page?.reason ?? 'unexpected answer'}`);
    }
    for (const note of page.notes) {
      if (typeof note?.id !== 'string' || typeof note.markdown !== 'string') continue;
      const name = safeFilename(note.filename, note.id);
      const target = join(state.folder, name);
      const previous = files[note.id];
      if (previous && previous !== name) rmSync(join(state.folder, previous), { force: true });
      if (existsSync(target) && readFileSync(target, 'utf8') === note.markdown) unchanged += 1;
      else { writeFileSync(target, note.markdown); written += 1; }
      files[note.id] = name;
    }
    cursor = page.next_cursor ?? cursor;
    // Saved after every page: an interrupted backfill resumes where it stopped.
    saveState(path, { folder: state.folder, cursor, files });
    if (!page.has_more) break;
  }
  return { status: 'ok', folder: state.folder, written, unchanged, calls_in_folder: Object.keys(files).length };
}

function safeFilename(filename, id) {
  const fallback = `${String(id).replace(/[^A-Za-z0-9]/g, '').slice(-6) || 'call'}.md`;
  if (typeof filename !== 'string') return fallback;
  const cleaned = basename(filename).replace(/[<>:"/\\|?*\x00-\x1f]/g, '-').replace(/^[.\s]+/, '').slice(0, 200);
  return cleaned.endsWith('.md') && cleaned.length > 3 ? cleaned : fallback;
}

function expandHome(value) {
  if (value === '~') return homedir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return join(homedir(), value.slice(2));
  return isAbsolute(value) ? value : resolve(value);
}

function readConfig(path) {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// Same private, atomic write as register.mjs: the config also holds the Harvest credential.
function saveState(path, callNotes) {
  const config = { ...readConfig(path), call_notes: callNotes };
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const temporaryPath = `${path}.${process.pid}.tmp`;
  writeFileSync(temporaryPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  try {
    renameSync(temporaryPath, path);
  } catch (error) {
    if (!existsSync(path)) throw error;
    rmSync(path, { force: true });
    renameSync(temporaryPath, path);
  }
  if (process.platform !== 'win32') chmodSync(path, 0o600);
}
