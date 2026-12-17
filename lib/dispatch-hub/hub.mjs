// Hub: discovers sessions, tails their sources, and serves snapshots.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appDataDir, listTranscripts, StepTranslator } from './antigravity.mjs';
import { applyEvent, buildSnapshot, createState } from './reducer.mjs';
import { eventsDir, homeDir, JsonlTail } from './store.mjs';
import { normalizeEvent, sanitizeId } from './schema.mjs';

const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'];

function countMd(dir) {
  try {
    return fs.readdirSync(dir).filter((f) => f.endsWith('.md') && !f.startsWith('_')).length;
  } catch {
    return 0;
  }
}

function countInbox(dir) {
  try {
    return fs
      .readdirSync(dir, { recursive: true })
      .filter((f) => typeof f === 'string' && f.endsWith('.md') && !path.basename(f).startsWith('_')).length;
  } catch {
    return 0;
  }
}

export function readMemoryCounts(memoryDir) {
  if (!fs.existsSync(memoryDir)) return null;
  const curated = MEMORY_TYPES.reduce((n, t) => n + countMd(path.join(memoryDir, t)), 0);
  return { curated, inbox: countInbox(path.join(memoryDir, 'inbox')) };
}

export function readCatalogCount(home) {
  try {
    const cat = JSON.parse(fs.readFileSync(path.join(home, 'skill-catalog.json'), 'utf8'));
    return Number.isFinite(cat.count) ? cat.count : Array.isArray(cat.skills) ? cat.skills.length : null;
  } catch {
    return null;
  }
}

export function createHub({
  env = process.env,
  home = homeDir(env),
  appDir = appDataDir(env),
  memoryDir = env.SHARED_MEMORY_DIR || path.join(os.homedir(), '.agents', 'memory'),
  now = () => Date.now(),
  maxSessions = 12,
  discoverEveryMs = 3000,
  extrasEveryMs = 10_000,
} = {}) {
  const sessions = new Map();
  let lastDiscover = 0;
  let extrasAt = 0;
  let extras = {};

  function record(id) {
    let rec = sessions.get(id);
    if (!rec) {
      rec = { id, state: createState(id), transcript: null, events: null, mtimeMs: 0 };
      sessions.set(id, rec);
    }
    return rec;
  }

  function attachTranscript(rec, file, mtimeMs) {
    rec.mtimeMs = Math.max(rec.mtimeMs, mtimeMs);
    if (rec.transcript) return;
    const translator = new StepTranslator({ sessionId: rec.id });
    const tail = new JsonlTail(
      file,
      (step) => {
        for (const ev of translator.translate(step)) {
          const norm = normalizeEvent(ev);
          if (norm) applyEvent(rec.state, norm);
        }
      },
      () => {
        translator.reset();
        rec.state = createState(rec.id);
      },
    );
    rec.transcript = { tail, translator, file };
  }

  function attachEvents(rec, file, mtimeMs) {
    rec.mtimeMs = Math.max(rec.mtimeMs, mtimeMs);
    if (rec.events) return;
    rec.events = {
      file,
      tail: new JsonlTail(file, (raw) => {
        const norm = normalizeEvent(raw);
        if (norm) applyEvent(rec.state, norm);
      }),
    };
  }

  function discover() {
    for (const t of listTranscripts(appDir, { limit: maxSessions })) attachTranscript(record(t.id), t.file, t.mtimeMs);
    const dir = eventsDir(env);
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.ndjson'));
    } catch {
      files = [];
    }
    for (const f of files) {
      const id = sanitizeId(f.slice(0, -'.ndjson'.length));
      if (!id) continue;
      const file = path.join(dir, f);
      try {
        attachEvents(record(id), file, fs.statSync(file).mtimeMs);
      } catch {
        // file vanished between readdir and stat
      }
    }
    const ranked = [...sessions.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of ranked.slice(maxSessions + 4)) sessions.delete(old.id);
  }

  function refresh({ force = false } = {}) {
    const t = now();
    if (force || t - lastDiscover >= discoverEveryMs) {
      lastDiscover = t;
      discover();
    }
    for (const rec of sessions.values()) {
      rec.transcript?.tail.poll();
      rec.events?.tail.poll();
    }
    if (t - extrasAt >= extrasEveryMs) {
      extrasAt = t;
      extras = { catalogCount: readCatalogCount(home), memory: readMemoryCounts(memoryDir) };
    }
  }

  function activity(rec) {
    return rec.state.session.lastActivityAt ?? rec.mtimeMs ?? 0;
  }

  function list() {
    refresh();
    return [...sessions.values()]
      .filter((r) => r.state.rev > 0)
      .sort((a, b) => activity(b) - activity(a))
      .map((r) => ({
        id: r.id,
        title: r.state.session.title,
        host: r.state.session.host,
        phase: r.state.session.phase,
        lastActivityAt: r.state.session.lastActivityAt,
      }));
  }

  function snapshot(id) {
    refresh();
    let rec = id ? sessions.get(id) : null;
    if (!rec) {
      rec = [...sessions.values()].filter((r) => r.state.rev > 0).sort((a, b) => activity(b) - activity(a))[0];
    }
    if (!rec) {
      const empty = buildSnapshot(createState('none'), { now: now(), extras });
      empty.session.phase = 'empty';
      return empty;
    }
    return buildSnapshot(rec.state, { now: now(), extras });
  }

  return { refresh, list, snapshot, sessions };
}
