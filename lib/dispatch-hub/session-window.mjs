// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Cross-4-host serialized session auto-window engine & L1 Episode JSONL store.
// Inspired by Hindsight session_sync: per-session checkThoughts -> extractEpisode,
// append-only device-sharded JSONL under ~/.agents/memory/episodes/YYYY-MM/ep-<deviceId>.jsonl.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateThoughts } from './memory-thoughts.mjs';
import { recordRsiOutcome } from './memory-rsi.mjs';
import { redact, safeText, sanitizeId } from './schema.mjs';

export const DEFAULT_SESSION_WINDOW_CONFIG = {
  enabled: true,
  turnsPerWindow: 8,
  idleMinutes: 10,
  maxUnsavedSteps: 60,
  stripToolStdout: true,
  maxErrorTailChars: 400,
  episodeRetentionDays: 90,
};

export const CUT_MARK = ' […已由窗口截断]';
export const WINDOW_STATE_FILE = 'session-window-state.json';

const SECRET_RE_LIST = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}\b/gi,
  /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/g,
  /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g,
  /[A-Za-z]:\\+Users\\+[^\\\s]+/gi,
  /\/(?:Users|home)\/[^/\s]+/g,
  /\b(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}["']?/gi,
];

function scrubSecrets(text) {
  let out = redact(String(text ?? ''));
  for (const re of SECRET_RE_LIST) {
    re.lastIndex = 0;
    out = out.replace(re, '[REDACTED_SECRET]');
  }
  return out;
}

function defaultStateDir(env = process.env) {
  if (env.ORCHESTRA_KIT_HOME) return path.resolve(env.ORCHESTRA_KIT_HOME);
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, '.orchestra-kit');
}

export function windowStatePath(stateDir = null, env = process.env) {
  const sDir = stateDir ? path.resolve(stateDir) : defaultStateDir(env);
  return path.join(sDir, WINDOW_STATE_FILE);
}

export function normalizeSessionWindowConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_SESSION_WINDOW_CONFIG;
  const num = (v, fb, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fb;
    return Math.min(max, Math.max(min, Math.trunc(n)));
  };
  return {
    enabled: r.enabled !== undefined ? Boolean(r.enabled) : d.enabled,
    turnsPerWindow: num(r.turnsPerWindow, d.turnsPerWindow, 2, 100),
    idleMinutes: num(r.idleMinutes, d.idleMinutes, 1, 180),
    maxUnsavedSteps: num(r.maxUnsavedSteps, d.maxUnsavedSteps, 10, 500),
    stripToolStdout: r.stripToolStdout !== undefined ? Boolean(r.stripToolStdout) : d.stripToolStdout,
    maxErrorTailChars: num(r.maxErrorTailChars, d.maxErrorTailChars, 80, 2000),
    episodeRetentionDays: num(r.episodeRetentionDays, d.episodeRetentionDays, 7, 365),
  };
}

function resolveDeviceId(env = process.env, stateDir = null) {
  if (env?.ORCHESTRA_KIT_DEVICE_ID) {
    const clean = String(env.ORCHESTRA_KIT_DEVICE_ID).toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-|-$/g, '');
    if (clean.length >= 3) return clean.slice(0, 24);
  }
  try {
    const sDir = stateDir ? path.resolve(stateDir) : defaultStateDir(env);
    const cfg = JSON.parse(fs.readFileSync(path.join(sDir, 'memory-sync.json'), 'utf8'));
    if (cfg?.deviceId && /^[a-z0-9][a-z0-9-]{2,23}$/.test(String(cfg.deviceId))) {
      return String(cfg.deviceId);
    }
  } catch {
    // fallback to host tag
  }
  const osTag = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'lnx';
  const hostShort = String(os.hostname() || 'host').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'host';
  return `${osTag}-${hostShort}`;
}

export function episodesMonthDir(storeDir, isoDate = new Date().toISOString()) {
  const ym = String(isoDate).slice(0, 7);
  const safeYm = /^\d{4}-\d{2}$/.test(ym) ? ym : new Date().toISOString().slice(0, 7);
  return path.join(storeDir, 'episodes', safeYm);
}

export function episodeShardPath(storeDir, { isoDate = new Date().toISOString(), deviceId = 'local' } = {}) {
  const safeDev = String(deviceId || 'local').toLowerCase().replace(/[^a-z0-9-]/g, '') || 'local';
  return path.join(episodesMonthDir(storeDir, isoDate), `ep-${safeDev}.jsonl`);
}

export function computeEpisodeHash({ host = '', sessionId = '', project = '', situation = '', outcome = '', turnRange = [0, 0] } = {}) {
  const payload = [host, sessionId, project, String(situation).trim().slice(0, 200), String(outcome).trim().slice(0, 200), `${turnRange[0]}-${turnRange[1]}`].join('|');
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

export function computeSessionContentHash({ host = '', sessionId = '', project = '', situation = '', outcome = '' } = {}) {
  const norm = (s, n) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, n);
  const payload = ['sc', host, sessionId, project, norm(situation, 140), norm(outcome, 200)].join('|');
  return createHash('sha256').update(payload, 'utf8').digest('hex').slice(0, 16);
}

function readWindowStateFile(stateDir, env) {
  const file = windowStatePath(stateDir, env);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      version: 1,
      seq: Number(raw?.seq) || 0,
      savedHashes: raw?.savedHashes && typeof raw.savedHashes === 'object' ? { ...raw.savedHashes } : {},
      cursors: raw?.cursors && typeof raw.cursors === 'object' ? { ...raw.cursors } : {},
    };
  } catch {
    return { version: 1, seq: 0, savedHashes: {}, cursors: {} };
  }
}

function writeWindowStateFile(stateDir, env, state) {
  const file = windowStatePath(stateDir, env);
  // Bound savedHashes to latest 2000 entries
  const keys = Object.keys(state.savedHashes || {});
  if (keys.length > 2000) {
    const trimmed = {};
    for (const k of keys.slice(-2000)) trimmed[k] = state.savedHashes[k];
    state.savedHashes = trimmed;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, fs.readFileSync(tmp));
    fs.rmSync(tmp, { force: true });
  }
}

export function hasSavedEpisodeHash(hash, { stateDir = null, env = process.env } = {}) {
  if (!hash) return false;
  const st = readWindowStateFile(stateDir, env);
  return Boolean(st.savedHashes[hash]);
}

export function recordSavedEpisodeHash(hash, { stateDir = null, env = process.env, ts = Date.now() } = {}) {
  if (!hash) return;
  const st = readWindowStateFile(stateDir, env);
  st.savedHashes[hash] = ts;
  writeWindowStateFile(stateDir, env, st);
}

export function appendEpisode(storeDir, episode, { stateDir = null, env = process.env, now = () => Date.now() } = {}) {
  const tsIso = episode.ts || new Date(now()).toISOString();
  const rawDev = String(episode.deviceId || resolveDeviceId(env, stateDir));
  const deviceId = sanitizeId(rawDev.toLowerCase().replace(/[^a-z0-9-]/g, ''), 'local');
  const rawYm = tsIso.slice(0, 7);
  const ym = /^\d{4}-\d{2}$/.test(rawYm) ? rawYm : new Date(now()).toISOString().slice(0, 7);
  const ws = readWindowStateFile(stateDir, env);

  const situation = scrubSecrets(String(episode.situation || '')).trim().slice(0, 400);
  const outcome = scrubSecrets(String(episode.outcome || '')).trim().slice(0, 500);
  const turnRange = Array.isArray(episode.turnRange) && episode.turnRange.length === 2
    ? [Number(episode.turnRange[0]) || 0, Number(episode.turnRange[1]) || 0]
    : [0, 0];
  const contentHash = episode.contentHash || computeEpisodeHash({
    host: episode.host || '',
    sessionId: episode.sessionId || '',
    project: episode.project || '',
    situation,
    outcome,
    turnRange,
  });
  const sessionContentHash = computeSessionContentHash({
    host: episode.host || '',
    sessionId: episode.sessionId || '',
    project: episode.project || '',
    situation,
    outcome,
  });

  if (ws.savedHashes[contentHash]) {
    return { skipped: true, reason: 'duplicate-hash', contentHash };
  }

  ws.seq += 1;
  const id = `ep:${ym}:${deviceId}:${String(ws.seq).padStart(5, '0')}`;
  const shard = episodeShardPath(storeDir, { isoDate: tsIso, deviceId });
  const actions = (Array.isArray(episode.actions) ? episode.actions : [])
    .slice(0, 12)
    .map((a) => scrubSecrets(String(a)).slice(0, 160));
  const errors = (Array.isArray(episode.errors) ? episode.errors : [])
    .slice(0, 6)
    .map((e) => scrubSecrets(String(e)).slice(0, 500));
  const entities = [...new Set((Array.isArray(episode.entities) ? episode.entities : [])
    .map((e) => scrubSecrets(String(e)))
    .filter((e) => e && !e.includes('[REDACTED') && !e.includes('[redacted]'))
    .map((e) => safeText(e, 64))
    .filter(Boolean))].slice(0, 16);

  const record = {
    schema: 1,
    id,
    ts: tsIso,
    host: sanitizeId(String(episode.host || 'agent').toLowerCase(), 'agent'),
    deviceId,
    sessionId: safeText(String(episode.sessionId || ''), 80),
    project: safeText(String(episode.project || ''), 80),
    trigger: ['turn-window', 'idle-timeout', 'max-steps', 'stop-hook', 'manual'].includes(episode.trigger)
      ? episode.trigger
      : 'turn-window',
    turnRange,
    situation,
    actions,
    errors,
    outcome,
    lesson: {
      text: scrubSecrets(String(episode.lesson?.text || episode.lesson || '')).trim().slice(0, 300),
      candidate: true,
    },
    entities,
    evidenceQuote: scrubSecrets(String(episode.evidenceQuote || outcome || situation)).trim().slice(0, 320),
    validFrom: /^\d{4}-\d{2}-\d{2}/.test(String(episode.validFrom || '')) ? String(episode.validFrom).slice(0, 10) : tsIso.slice(0, 10),
    observedAt: tsIso,
    contentHash,
    status: 'raw',
    ...(Array.isArray(episode.appliedRules) && episode.appliedRules.length
      ? {
          appliedRules: episode.appliedRules
            .slice(0, 12)
            .map((r) => ({ id: safeText(scrubSecrets(String(r?.id || r || '')), 160), at: String(r?.at || tsIso) }))
            .filter((r) => r.id),
        }
      : {}),
  };

  fs.mkdirSync(path.dirname(shard), { recursive: true });
  fs.appendFileSync(shard, `${JSON.stringify(record)}\n`, 'utf8');
  const savedAt = now();
  ws.savedHashes[contentHash] = savedAt;
  ws.savedHashes[sessionContentHash] = savedAt;
  writeWindowStateFile(stateDir, env, ws);
  return { skipped: false, episode: record, file: shard, relPath: path.relative(storeDir, shard).split(path.sep).join('/') };
}

function walkJsonl(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkJsonl(p, out);
    else if (e.isFile() && e.name.endsWith('.jsonl')) out.push(p);
  }
  return out;
}

export function listEpisodes(storeDir, {
  limit = 100,
  sessionId = '',
  host = '',
  device = '',
  project = '',
} = {}) {
  const root = path.join(storeDir || '', 'episodes');
  if (!storeDir || !fs.existsSync(root)) return { files: 0, total: 0, items: [] };
  const files = walkJsonl(root);
  const all = [];
  const wantSid = String(sessionId || '').toLowerCase();
  const wantHost = String(host || '').toLowerCase();
  const wantDev = String(device || '').toLowerCase();
  const wantProj = String(project || '').toLowerCase();

  for (const file of files) {
    const rel = path.relative(storeDir, file).split(path.sep).join('/');
    let raw;
    try {
      raw = fs.readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    const lines = raw.split('\n');
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i].trim();
      if (!line) continue;
      let ep;
      try {
        ep = JSON.parse(line);
      } catch {
        continue;
      }
      if (!ep || !ep.id) continue;
      if (wantSid) {
        const s = String(ep.sessionId || '').toLowerCase();
        if (!s || (s !== wantSid && !s.startsWith(wantSid.slice(0, 8)))) continue;
      }
      if (wantHost && String(ep.host || '').toLowerCase() !== wantHost) continue;
      if (wantDev && String(ep.deviceId || '').toLowerCase() !== wantDev) continue;
      if (wantProj && String(ep.project || '').toLowerCase() !== wantProj) continue;
      all.push({
        ...ep,
        file: rel,
        lineIndex: i,
        date: String(ep.ts || ep.validFrom || '').slice(0, 10),
        tsMs: Number.isFinite(Date.parse(ep.ts)) ? Date.parse(ep.ts) : 0,
      });
    }
  }
  all.sort((a, b) => b.tsMs - a.tsMs || String(b.id).localeCompare(String(a.id)));
  return {
    files: files.length,
    total: all.length,
    items: limit > 0 ? all.slice(0, limit) : all,
  };
}

export function archiveExpiredEpisodes(storeDir, { retentionDays = 90, dryRun = false, now = () => Date.now() } = {}) {
  const root = path.join(storeDir || '', 'episodes');
  if (!storeDir || !fs.existsSync(root)) return [];
  const cutoffMs = now() - retentionDays * 86_400_000;
  const archived = [];
  let rootReal;
  try { rootReal = fs.realpathSync(root); } catch { return []; }
  let seq = 0;
  for (const file of walkJsonl(root)) {
    let fileReal;
    try { fileReal = fs.realpathSync(file); } catch { continue; }
    if (!fileReal.startsWith(rootReal + path.sep)) continue;
    const relInside = path.relative(rootReal, fileReal);
    const monthFolder = relInside.split(path.sep)[0] || '';
    const ymMatch = /^(\d{4})-(\d{2})$/.exec(monthFolder);
    const monthEndMs = ymMatch ? Date.UTC(Number(ymMatch[1]), Number(ymMatch[2]), 0, 23, 59, 59) : Infinity;
    let st;
    try { st = fs.statSync(fileReal); } catch { continue; }
    if (st.mtimeMs > cutoffMs || monthEndMs > cutoffMs) continue;
    let dest = path.join(storeDir, 'archive', 'episodes', relInside);
    if (fs.existsSync(dest)) {
      const ext = path.extname(dest) || '.jsonl';
      const base = dest.slice(0, -ext.length);
      do {
        seq += 1;
        dest = `${base}-${now()}-${seq}${ext}`;
      } while (fs.existsSync(dest));
    }
    if (!dryRun) {
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      try { fs.renameSync(fileReal, dest); } catch {
        fs.copyFileSync(fileReal, dest);
        fs.unlinkSync(fileReal);
      }
    }
    archived.push(path.relative(path.join(storeDir, 'archive'), dest).split(path.sep).join('/'));
  }
  return archived;
}

function compactToolAction(ev) {
  const name = ev.tool || ev.name || 'tool';
  const sum = String(ev.summary || ev.target || '').replace(/\s+/g, ' ').trim();
  const short = sum.length > 64 ? `${sum.slice(0, 64)}…` : sum;
  return short ? `${name}(${short})` : name;
}

function clipErrorTail(raw, maxChars = 400) {
  const s = scrubSecrets(String(raw || '')).replace(/\s+/g, ' ').trim();
  if (s.length <= maxChars) return s;
  return `${s.slice(-maxChars)}${CUT_MARK}`;
}

export function createSessionWindowManager({
  storeDir,
  stateDir = null,
  hostScope = '',
  env = process.env,
  config = DEFAULT_SESSION_WINDOW_CONFIG,
  thoughtsConfig = {},
  onThought = null,
  onEpisode = null,
  now = () => Date.now(),
} = {}) {
  const cfg = normalizeSessionWindowConfig(config);
  const buffers = new Map(); // sessionId -> window buffer

  function getBuf(sessionId) {
    let buf = buffers.get(sessionId);
    if (!buf) {
      buf = {
        sessionId,
        windowSeq: 0,
        turns: 0,
        steps: 0,
        fromTurn: 1,
        asks: [],
        actions: [],
        errors: [],
        lastOutcome: '',
        entities: new Set(),
        project: '',
        lastEventAt: 0,
        extracting: false,
        lastExtractedAt: '',
        episodesInSession: 0,
        sentMemoryIds: new Set(),
        injectedRuleIds: new Set(),
        hadUserCorrection: false,
        setAsideIds: new Set(),
        activeThoughts: [],
      };
      buffers.set(sessionId, buf);
    }
    return buf;
  }

  function extractEntitiesFromText(text) {
    const clean = scrubSecrets(String(text || ''));
    const out = [];
    for (const m of clean.match(/[A-Za-z0-9][A-Za-z0-9._/-]{2,}/g) || []) {
      if (out.length >= 12) break;
      if (m.includes('REDACTED') || m.includes('redacted')) continue;
      const base = path.posix.basename(m.replace(/\\/g, '/'));
      if (base.length >= 3 && !/^\d+$/.test(base) && !base.includes('REDACTED') && !base.includes('redacted')) out.push(base);
    }
    return out;
  }

  function flush(sessionId, trigger = 'turn-window') {
    if (!cfg.enabled || !storeDir) return null;
    const buf = buffers.get(sessionId);
    if (!buf || buf.steps === 0) return null;

    buf.extracting = true;
    try {
      const toTurn = buf.fromTurn + Math.max(0, buf.turns - 1);
      const situation = buf.asks[0] || `${buf.project || hostScope || 'session'} task`;
      const outcome = buf.lastOutcome || (buf.errors.length ? `Encountered ${buf.errors.length} error(s)` : `${buf.actions.length} action(s) completed`);
      const lessonText = buf.errors.length && buf.lastOutcome
        ? `${buf.errors[0].slice(0, 120)} -> ${buf.lastOutcome.slice(0, 120)}`
        : '';

      const appliedRules = [...buf.injectedRuleIds].slice(0, 12).map((id) => ({ id, at: new Date(now()).toISOString() }));
      const hadErrorsOrCorrection = buf.errors.length > 0 || buf.hadUserCorrection;

      const res = appendEpisode(storeDir, {
        ts: new Date(now()).toISOString(),
        host: hostScope || 'agent',
        sessionId,
        project: buf.project,
        trigger,
        turnRange: [buf.fromTurn, toTurn],
        situation,
        actions: buf.actions,
        errors: buf.errors,
        outcome,
        lesson: { text: lessonText, candidate: true },
        entities: [...buf.entities],
        appliedRules,
        evidenceQuote: buf.lastOutcome || buf.errors[0] || situation,
      }, { stateDir, env, now });

      if (!res.skipped && appliedRules.length > 0) {
        const errBlob = buf.errors.join(' ').toLowerCase();
        const hasSignal = Boolean(buf.lastOutcome) || buf.actions.length > 0 || buf.errors.length > 0 || buf.hadUserCorrection;
        if (hasSignal) {
          for (const r of appliedRules) {
            const idBase = path.posix.basename(String(r.id), '.md').toLowerCase().replace(/^(user|feedback|project|reference)_/, '');
            const hitViolation = buf.hadUserCorrection || (hadErrorsOrCorrection && idBase.length >= 4 && errBlob.includes(idBase));
            if (hitViolation || (!buf.errors.length && !buf.hadUserCorrection)) {
              recordRsiOutcome(stateDir, {
                memoryId: r.id,
                outcome: hitViolation ? 'violation' : 'implicit_pass',
                host: hostScope || 'agent',
                sessionId,
                now,
              }, env);
            }
          }
        }
      }

      buf.windowSeq += 1;
      buf.fromTurn = toTurn + 1;
      buf.turns = 0;
      buf.steps = 0;
      buf.asks = [];
      buf.actions = [];
      buf.errors = [];
      buf.lastOutcome = '';
      buf.entities.clear();
      buf.injectedRuleIds.clear();
      buf.hadUserCorrection = false;

      if (!res.skipped) {
        buf.episodesInSession += 1;
        buf.lastExtractedAt = res.episode.ts;
        if (typeof onEpisode === 'function') onEpisode(res.episode, res.relPath);
      }
      return res;
    } finally {
      buf.extracting = false;
    }
  }

  function ingest(sessionId, normEvent, state = null) {
    if (!cfg.enabled || !sessionId || sessionId === 'default' || sessionId === 'none' || !normEvent) {
      return { flushed: null, thoughts: [] };
    }
    const buf = getBuf(sessionId);
    const tsMs = Number.isFinite(Number(normEvent.ts)) ? Number(normEvent.ts) : now();
    buf.lastEventAt = Math.max(buf.lastEventAt, tsMs);
    if (state?.session?.workspace) {
      buf.project = path.basename(String(state.session.workspace).replace(/[\\/]+$/, ''));
    }

    let thoughts = [];
    const kind = normEvent.kind;

    const triggerThoughtCheck = (txt) => {
      thoughts = evaluateThoughts({
        storeDir,
        stateDir,
        env,
        query: txt,
        entities: [...buf.entities],
        project: buf.project,
        host: hostScope,
        sessionId,
        sentMemoryIds: buf.sentMemoryIds,
        setAsideIds: buf.setAsideIds,
        config: thoughtsConfig,
        recordEmit: true,
        now,
      });
      for (const th of thoughts) {
        buf.sentMemoryIds.add(th.provenanceId);
        buf.injectedRuleIds.add(th.provenanceId);
        buf.activeThoughts.unshift(th);
      }
      if (buf.activeThoughts.length > 6) buf.activeThoughts = buf.activeThoughts.slice(0, 6);
      if (thoughts.length && typeof onThought === 'function') onThought(sessionId, thoughts);
    };

    if (kind === 'user' || kind === 'turn.user' || normEvent.role === 'user') {
      const txt = scrubSecrets(normEvent.text || normEvent.title || '').replace(/\s+/g, ' ').trim();
      if (txt) {
        buf.turns += 1;
        buf.steps += 1;
        if (buf.asks.length < 4) buf.asks.push(txt.slice(0, 240));
        for (const e of extractEntitiesFromText(txt)) buf.entities.add(e);
        triggerThoughtCheck(txt);
      }
    } else if (kind === 'session.start') {
      const txt = scrubSecrets(normEvent.title || normEvent.text || '').replace(/\s+/g, ' ').trim();
      if (txt && !buf.asks.includes(txt.slice(0, 240))) {
        buf.turns += 1;
        buf.steps += 1;
        if (buf.asks.length < 4) buf.asks.push(txt.slice(0, 240));
        for (const e of extractEntitiesFromText(txt)) buf.entities.add(e);
        triggerThoughtCheck(txt);
      }
    } else if (kind === 'session.summary') {
      const askTxt = scrubSecrets(normEvent.lastAsk || normEvent.ask || '').replace(/\s+/g, ' ').trim();
      if (askTxt && !buf.asks.includes(askTxt.slice(0, 240))) {
        buf.turns += 1;
        buf.steps += 1;
        if (buf.asks.length < 4) buf.asks.push(askTxt.slice(0, 240));
        for (const e of extractEntitiesFromText(askTxt)) buf.entities.add(e);
        triggerThoughtCheck(askTxt);
      }
      const outTxt = scrubSecrets(normEvent.lastOutcome || normEvent.outcome || '').replace(/\s+/g, ' ').trim();
      if (outTxt) {
        buf.lastOutcome = outTxt.slice(0, 400);
        buf.steps += 1;
      }
    } else if (kind === 'note') {
      const txt = scrubSecrets(normEvent.text || '').replace(/\s+/g, ' ').trim();
      if (txt) {
        if (!buf.lastOutcome) buf.lastOutcome = txt.slice(0, 400);
        buf.steps += 1;
      }
    } else if (kind === 'tool' || kind === 'tool.call' || kind === 'tool.start') {
      buf.steps += 1;
      if (kind !== 'tool.start') buf.turns += 1;
      const sig = compactToolAction({ ...normEvent, summary: scrubSecrets(normEvent.summary || normEvent.target || '') });
      if (buf.actions.length < 12) buf.actions.push(sig);
      for (const e of extractEntitiesFromText(normEvent.summary || normEvent.target || '')) buf.entities.add(e);
    } else if (kind === 'tool.end' || kind === 'tool.result' || kind === 'tool.error') {
      buf.steps += 1;
      // Intentionally strip normal tool stdout to keep Episodes high-signal.
      if (normEvent.ok === false || normEvent.isError === true || kind === 'tool.error' || normEvent.error) {
        const errText = clipErrorTail(normEvent.error || normEvent.summary || 'tool error', cfg.maxErrorTailChars);
        if (buf.errors.length < 6) buf.errors.push(errText);
      }
    } else if (kind === 'assistant' || kind === 'outcome' || kind === 'turn.end') {
      const out = scrubSecrets(normEvent.text || normEvent.summary || '').replace(/\s+/g, ' ').trim();
      if (out) {
        buf.lastOutcome = out.slice(0, 400);
        buf.steps += 1;
      }
    }

    let flushed = null;
    if (buf.turns >= cfg.turnsPerWindow) {
      flushed = flush(sessionId, 'turn-window');
    } else if (buf.steps >= cfg.maxUnsavedSteps) {
      flushed = flush(sessionId, 'max-steps');
    }
    return { flushed, thoughts };
  }

  function sweepIdle() {
    if (!cfg.enabled) return [];
    const cutoff = now() - cfg.idleMinutes * 60_000;
    const results = [];
    for (const [sid, buf] of buffers.entries()) {
      if (buf.steps > 0 && buf.lastEventAt > 0 && buf.lastEventAt <= cutoff) {
        const r = flush(sid, 'idle-timeout');
        if (r) results.push(r);
      }
    }
    return results;
  }

  function getWindowStatus(sessionId) {
    if (!cfg.enabled) {
      return {
        enabled: false,
        state: 'disabled',
        turns: 0,
        turnsMax: cfg.turnsPerWindow,
        idleSec: 0,
        idleMaxSec: cfg.idleMinutes * 60,
        windowSeq: 0,
        lastExtractedAt: '',
        episodesInSession: 0,
        activeThoughts: [],
      };
    }
    const buf = sessionId ? buffers.get(sessionId) : null;
    if (!buf) {
      return {
        enabled: true,
        state: 'idle',
        turns: 0,
        turnsMax: cfg.turnsPerWindow,
        idleSec: 0,
        idleMaxSec: cfg.idleMinutes * 60,
        windowSeq: 0,
        lastExtractedAt: '',
        episodesInSession: 0,
        activeThoughts: [],
      };
    }
    const idleSec = buf.lastEventAt > 0 ? Math.max(0, Math.floor((now() - buf.lastEventAt) / 1000)) : 0;
    const wState = buf.extracting ? 'extracting' : (buf.steps > 0 ? 'active' : 'idle');
    return {
      enabled: true,
      state: wState,
      turns: buf.turns,
      turnsMax: cfg.turnsPerWindow,
      idleSec,
      idleMaxSec: cfg.idleMinutes * 60,
      windowSeq: buf.windowSeq,
      lastExtractedAt: buf.lastExtractedAt,
      episodesInSession: buf.episodesInSession,
      activeThoughts: buf.activeThoughts.slice(0, 2),
    };
  }

  function recordInjectedRules(sessionId, ruleIds = []) {
    if (!cfg.enabled || !sessionId || sessionId === 'default' || sessionId === 'none') return;
    const buf = getBuf(sessionId);
    for (const id of Array.isArray(ruleIds) ? ruleIds : []) {
      const clean = safeText(String(id || ''), 160);
      if (clean) buf.injectedRuleIds.add(clean);
    }
  }

  function markSessionCorrection(sessionId) {
    if (!cfg.enabled || !sessionId || sessionId === 'default' || sessionId === 'none') return;
    getBuf(sessionId).hadUserCorrection = true;
  }

  return { config: cfg, ingest, flush, sweepIdle, getWindowStatus, recordInjectedRules, markSessionCorrection };
}
