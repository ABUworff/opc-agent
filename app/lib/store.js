import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.join(__dirname, '..', 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const STATE_FILE = path.join(DATA_DIR, 'state.json');
const OUTBOX_FILE = path.join(DATA_DIR, 'outbox.json');
const EVENTS_FILE = path.join(DATA_DIR, 'events.jsonl');
const PUBLISHED_FILE = path.join(DATA_DIR, 'published.jsonl');

function readJson(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(file, data) {
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

function appendLine(file, obj) {
  fs.appendFileSync(file, JSON.stringify(obj) + '\n', 'utf8');
}

export const defaultState = () => ({
  version: 1,
  phase: 'idle',
  run_count: 0,
  last_run_at: null,
  checkpoint: null,
  budget: { used: 0, limit: 100, degrade_level: 0 },
  kill_switch: false,
  created_at: new Date().toISOString(),
});

export const loadState = () => readJson(STATE_FILE, defaultState());
export const saveState = (s) => writeJsonAtomic(STATE_FILE, s);
export const loadOutbox = () => readJson(OUTBOX_FILE, []);
export const saveOutbox = (o) => writeJsonAtomic(OUTBOX_FILE, o);

export function readEvents(n = 50) {
  if (!fs.existsSync(EVENTS_FILE)) return [];
  return fs
    .readFileSync(EVENTS_FILE, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .slice(-n)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return { raw: l };
      }
    });
}

export function emit(type, payload = {}) {
  const ev = {
    type,
    at: new Date().toISOString(),
    run_id: payload.run_id ?? null,
    ...payload,
  };
  appendLine(EVENTS_FILE, ev);
  return ev;
}

export const appendPublished = (item) => appendLine(PUBLISHED_FILE, item);

export function readPublished() {
  if (!fs.existsSync(PUBLISHED_FILE)) return [];
  return fs
    .readFileSync(PUBLISHED_FILE, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

export function resetAll() {
  for (const f of [STATE_FILE, OUTBOX_FILE, EVENTS_FILE, PUBLISHED_FILE]) {
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}
