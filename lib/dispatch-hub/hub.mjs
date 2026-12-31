// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Hub: discovers sessions, tails their sources, and serves snapshots.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { appDataDir, listTranscripts, StepTranslator, transcriptPath } from './antigravity.mjs';
import {
  codexSessionsDir,
  listCodexTranscripts,
  readCodexFocusedSession,
  readCodexSessionMeta,
  resolveCodexTranscriptFile,
  CodexStepTranslator,
} from '../adapters/transcripts/codex.mjs';
import {
  zcodeRolloutDir,
  listZcodeTranscripts,
  readZcodeSessionMeta,
  resolveZcodeTranscriptFile,
  ZcodeStepTranslator,
} from '../adapters/transcripts/zcode.mjs';
import { dshSessionsDir, listDshTranscripts, resolveDshTranscriptFile, DshStepTranslator, ZstdJsonlTail } from '../adapters/transcripts/dsh.mjs';
import { applyEvent, buildSnapshot, createState } from './reducer.mjs';
import { eventsDir, homeDir, JsonlTail } from './store.mjs';
import { normalizeEvent, sanitizeId } from './schema.mjs';
import { loadAppearance, saveAppearance } from './appearance.mjs';
import { loadPricingConfig } from './pricing.mjs';
import { createUsageLedger } from './usage-ledger.mjs';

import {
  buildSessionMemorySummary,
  getMemoryFingerprint,
  listCurated,
  listInbox,
  listSuperseded,
  readMemoryItem,
} from './memory-reader.mjs';
import { createSummaryService } from './memory-summary.mjs';
import { searchIndexedMemory } from './memory-index.mjs';
import { createSessionWindowManager, listEpisodes } from './session-window.mjs';
import { recordThoughtMetric } from './memory-thoughts.mjs';
import { loadTaxonomyPolicy } from './memory-policy.mjs';
import { buildRsiHealthSummary } from './memory-rsi.mjs';
import { createDeviceAuthManager } from './github-device-auth.mjs';
import { loadHooksConfig } from '../../skills/team-memory/scripts/team-memory.mjs';
import { loadCursor, loadQueue, readPromotionLog } from '../../skills/team-memory/scripts/auto-promote.mjs';
import { getSyncStatus, setupSync } from '../../skills/team-memory/scripts/memory-sync.mjs';

const MEMORY_SYNC_SCRIPT = fileURLToPath(new URL('../../skills/team-memory/scripts/memory-sync.mjs', import.meta.url));

function runSyncWorker(args, { env = process.env, timeoutMs = 150_000 } = {}) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };
    let child;
    try {
      child = spawn(process.execPath, [MEMORY_SYNC_SCRIPT, ...args], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      return done({ ok: false, error: e?.message || 'failed to spawn memory-sync worker' });
    }
    const timer = setTimeout(() => {
      try { child.kill('SIGTERM'); } catch {}
      done({ ok: false, error: `Memory sync worker timed out after ${Math.round(timeoutMs / 1000)}s` });
    }, timeoutMs);
    timer.unref?.();
    child.stdout?.setEncoding('utf8');
    child.stderr?.setEncoding('utf8');
    child.stdout?.on('data', (chunk) => { stdout += chunk; });
    child.stderr?.on('data', (chunk) => { stderr += chunk; });
    child.on('error', (err) => done({ ok: false, error: err?.message || 'memory-sync worker error' }));
    child.on('close', (code) => {
      const text = stdout.trim();
      if (text) {
        try {
          const parsed = JSON.parse(text);
          if (parsed && typeof parsed === 'object') return done(parsed);
        } catch {
          // fall through to generic error
        }
      }
      if (code === 0) return done({ ok: true });
      return done({ ok: false, error: stderr.trim() || text || `memory-sync exited with code ${code}` });
    });
  });
}

export function readMemoryCounts(memoryDir) {
  const fp = getMemoryFingerprint(memoryDir);
  if (!fp) return null;
  return {
    curated: fp.curated,
    inbox: fp.inboxFiles,
    byType: fp.byType,
    fingerprint: fp.fingerprint,
  };
}

export function readCatalogCount(home, hostScope = '') {
  const scope = sanitizeId(String(hostScope || '').toLowerCase(), '');
  const candidates = scope
    ? [path.join(home, `skill-catalog.${scope}.json`), path.join(home, 'skill-catalog.json')]
    : [path.join(home, 'skill-catalog.json')];
  for (const file of candidates) {
    try {
      const cat = JSON.parse(fs.readFileSync(file, 'utf8'));
      const count = Number.isFinite(cat.count) ? cat.count : Array.isArray(cat.skills) ? cat.skills.length : null;
      if (count !== null) return count;
    } catch {
      // try next fallback
    }
  }
  return null;
}

export function createHub({
  env = process.env,
  home = homeDir(env),
  appDir = appDataDir(env),
  codexDir = codexSessionsDir(env),
  zcodeDir = zcodeRolloutDir(env),
  dshDir = dshSessionsDir(env),
  hostScope = '',
  transcriptAdapter = null,
  memoryDir = env.SHARED_MEMORY_DIR || path.join(os.homedir(), '.agents', 'memory'),
  now = () => Date.now(),
  maxSessions = 12,
  discoverEveryMs = 3000,
  extrasEveryMs = 10_000,
  staleAfterMs = 120_000,
  summaryRunner = null,
  deviceAuthManager = null,
} = {}) {
  const scope = sanitizeId(String(hostScope || env.ORCHESTRA_KIT_HOST_SCOPE || '').toLowerCase(), '');
  const deviceAuth = deviceAuthManager || createDeviceAuthManager({ env });
  const sessions = new Map();
  const childSessions = new Map();
  const childParents = new Map();
  const knownChildren = new Set();
  let defaultReconciled = false;
  let focusedSessionId = '';
  let lastExplicitSessionId = '';
  let lastFocusedLookupId = '';
  let lastFocusedLookupAt = 0;
  let lastDiscover = 0;
  const activeHintCache = new Map();

  function readActiveSessionHint(hostName) {
    if (!hostName) return '';
    const file = path.join(home, 'telemetry', `active-sessions-${hostName}.json`);
    let st;
    try {
      st = fs.statSync(file);
    } catch {
      return '';
    }
    const fp = `${st.mtimeMs}:${st.size}`;
    const cached = activeHintCache.get(file);
    if (cached && cached.fp === fp) {
      if (cached.ts && now() - cached.ts > 2 * 3600_000) return '';
      return cached.sessionId;
    }
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      const latest = parsed?.latest;
      const sid = sanitizeId(latest?.session || '', '');
      const ts = Number(latest?.ts || 0);
      const validSid = sid && sid !== 'default' ? sid : '';
      activeHintCache.set(file, { fp, sessionId: validSid, ts });
      if (ts && now() - ts > 2 * 3600_000) return '';
      return validSid;
    } catch {
      activeHintCache.set(file, { fp, sessionId: '', ts: 0 });
      return '';
    }
  }
  let extrasAt = 0;
  let extras = { hostScope: scope };
  let memCache = { fingerprint: '', byType: null, curated: [], superseded: [], inboxFiles: 0, inboxTotal: 0, inbox: [], episodeFiles: 0, episodes: [] };
  const summaryService = createSummaryService({ env, home, runner: summaryRunner, now });
  const ledger = createUsageLedger({ home, hostScope: scope || 'antigravity', now });
  const hooksCfgAtInit = loadHooksConfig(env).config;
  const sessionWindow = createSessionWindowManager({
    storeDir: memoryDir,
    stateDir: home,
    hostScope: scope || 'antigravity',
    env,
    config: hooksCfgAtInit.sessionWindow,
    thoughtsConfig: hooksCfgAtInit.thoughts,
    now,
  });
  let lastIdleSweepAt = 0;

  function applyAndRecord(targetState, norm) {
    applyEvent(targetState, norm);
    if (norm.kind === 'usage') {
      ledger.record({
        session: targetState.session.id,
        seq: targetState.usage.requests,
        ts: norm.ts,
        model: norm.model || targetState.usage.lastModel || targetState.session.model || '',
        input: norm.input,
        cacheRead: norm.cacheRead,
        output: norm.output,
      });
    }
    try {
      sessionWindow.ingest(targetState.session.id, norm, targetState);
    } catch {
      // session window is strictly fail-open
    }
  }

  function getHostAdapter() {
    if (transcriptAdapter) return transcriptAdapter;
    if (!scope || scope === 'antigravity') {
      return {
        list: (limit) => listTranscripts(appDir, { limit }),
        childPath: (childId) => transcriptPath(appDir, childId),
        createTranslator: (sessionId) => new StepTranslator({ sessionId }),
      };
    }
    if (scope === 'codex') {
      return {
        list: (limit) => listCodexTranscripts(codexDir, { limit }),
        childPath: (childId) => resolveCodexTranscriptFile(codexDir, childId),
        readMeta: (file) => readCodexSessionMeta(file),
        focusedSession: () => readCodexFocusedSession(codexDir),
        createTranslator: (sessionId) => new CodexStepTranslator({ sessionId }),
      };
    }
    if (scope === 'zcode') {
      return {
        list: (limit) => listZcodeTranscripts(zcodeDir, { limit }),
        childPath: (childId) => resolveZcodeTranscriptFile(zcodeDir, childId),
        readMeta: (file) => readZcodeSessionMeta(file),
        focusedSession: () => readActiveSessionHint('zcode'),
        createTranslator: (sessionId) => new ZcodeStepTranslator({ sessionId }),
      };
    }
    if (scope === 'dsh') {
      return {
        list: (limit) => listDshTranscripts(dshDir, { limit }),
        childPath: (childId) => resolveDshTranscriptFile(dshDir, childId),
        focusedSession: () => readActiveSessionHint('dsh'),
        createTranslator: (sessionId) => new DshStepTranslator({ sessionId }),
        createTail: (file, onRec, onReset) => new ZstdJsonlTail(file, onRec, onReset),
      };
    }
    return {
      list: () => [],
      childPath: () => '',
      createTranslator: () => null,
    };
  }

  function belongsToHost(rec) {
    if (!rec) return false;
    if (!scope) return true;
    const h = String(rec.state?.session?.host || '').toLowerCase();
    return !h || h === scope;
  }

  function ensureMemoryCache(force = false) {
    const fp = getMemoryFingerprint(memoryDir);
    if (!fp) {
      memCache = { fingerprint: '', byType: null, curated: [], superseded: [], inboxFiles: 0, inboxTotal: 0, inbox: [], episodeFiles: 0, episodes: [] };
      return null;
    }
    if (!force && fp.fingerprint === memCache.fingerprint) return memCache;
    const cur = listCurated(memoryDir);
    const sup = listSuperseded(memoryDir);
    const inb = listInbox(memoryDir, { limit: 150 });
    const eps = listEpisodes(memoryDir, { limit: 120 });
    memCache = {
      fingerprint: fp.fingerprint,
      byType: cur.byType,
      curated: cur.items,
      superseded: sup,
      inboxFiles: inb.files,
      inboxTotal: inb.totalEntries,
      inbox: inb.items,
      episodeFiles: eps.files,
      episodes: eps.items,
    };
    return memCache;
  }

  function record(id) {
    let rec = sessions.get(id);
    if (!rec) {
      rec = { id, state: createState(id), transcript: null, events: null, mtimeMs: 0 };
      sessions.set(id, rec);
    }
    return rec;
  }

  function attachTranscript(rec, file, mtimeMs, adapter) {
    rec.mtimeMs = Math.max(rec.mtimeMs, mtimeMs);
    if (rec.transcript) return;
    const translator = adapter?.createTranslator ? adapter.createTranslator(rec.id) : new StepTranslator({ sessionId: rec.id });
    if (!translator) return;
    const onRec = (step) => {
      for (const ev of translator.translate(step)) {
        const norm = normalizeEvent(ev);
        if (norm) applyAndRecord(rec.state, norm);
      }
    };
    const onReset = () => {
      translator.reset();
      rec.state = createState(rec.id);
    };
    const tail = adapter?.createTail
      ? adapter.createTail(file, onRec, onReset)
      : new JsonlTail(file, onRec, onReset);
    rec.transcript = { tail, translator, file };
  }

  function attachEvents(rec, file, mtimeMs) {
    rec.mtimeMs = Math.max(rec.mtimeMs, mtimeMs);
    if (rec.events) return;
    rec.events = {
      file,
      tail: new JsonlTail(file, (raw) => {
        const norm = normalizeEvent(raw);
        if (!norm) return;
        if (scope && norm.host && String(norm.host).toLowerCase() !== scope) return;
        applyAndRecord(rec.state, norm);
      }),
    };
  }

  function ensureChildSession(childId, explicitFile = '') {
    if (!childId || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(childId)) return null;
    const adapter = getHostAdapter();
    const file = explicitFile || adapter.childPath(childId);
    if (!file) return null;
    knownChildren.add(childId);
    if (sessions.has(childId)) sessions.delete(childId);
    let rec = childSessions.get(childId);
    if (!rec) {
      const translator = adapter.createTranslator(childId);
      if (!translator) return null;
      const onRec = (step) => {
        for (const ev of translator.translate(step)) {
          const norm = normalizeEvent(ev);
          if (norm) applyAndRecord(rec.state, norm);
        }
      };
      const onReset = () => {
        translator.reset();
        rec.state = createState(childId);
      };
      const tail = adapter.createTail
        ? adapter.createTail(file, onRec, onReset)
        : new JsonlTail(file, onRec, onReset);
      rec = { id: childId, state: createState(childId), tail, translator, file };
      childSessions.set(childId, rec);
    }
    return rec;
  }

  function scanEventDir(dir) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.ndjson'));
    } catch {
      files = [];
    }
    for (const f of files) {
      const id = sanitizeId(f.slice(0, -'.ndjson'.length));
      if (!id || knownChildren.has(id)) continue;
      const file = path.join(dir, f);
      try {
        attachEvents(record(id), file, fs.statSync(file).mtimeMs);
      } catch {
        // file vanished between readdir and stat
      }
    }
  }

  function discover() {
    const adapter = getHostAdapter();
    const listCap = (scope === 'codex' || scope === 'zcode')
      ? Math.max(maxSessions * 3, maxSessions + knownChildren.size + 12)
      : maxSessions + knownChildren.size;
    for (const t of adapter.list(listCap)) {
      if (adapter.readMeta) {
        const meta = adapter.readMeta(t.file);
        if (meta?.isSubagent && meta.parentThreadId) {
          knownChildren.add(t.id);
          sessions.delete(t.id);
          childParents.set(t.id, {
            parentId: meta.parentThreadId,
            nickname: meta.agentNickname || '',
            role: meta.agentRole || '',
            file: t.file,
            mtimeMs: t.mtimeMs,
          });
          ensureChildSession(t.id, t.file);
          if (!sessions.has(meta.parentThreadId)) {
            const pFile = adapter.childPath(meta.parentThreadId);
            if (pFile) {
              try {
                attachTranscript(record(meta.parentThreadId), pFile, fs.statSync(pFile).mtimeMs, adapter);
              } catch {
                // parent file vanished
              }
            }
          }
          continue;
        }
      }
      if (knownChildren.has(t.id)) continue;
      attachTranscript(record(t.id), t.file, t.mtimeMs, adapter);
    }
    if (scope) {
      scanEventDir(eventsDir(env, scope));
      if (scope === 'antigravity') scanEventDir(eventsDir(env));
    } else {
      const rootEvents = eventsDir(env);
      scanEventDir(rootEvents);
      try {
        for (const e of fs.readdirSync(rootEvents, { withFileTypes: true })) {
          if (e.isDirectory()) scanEventDir(path.join(rootEvents, e.name));
        }
      } catch {
        // ignore missing events dir
      }
    }
    const ranked = [...sessions.values()].sort((a, b) => b.mtimeMs - a.mtimeMs);
    for (const old of ranked.slice(maxSessions + 4)) {
      if (old.id !== focusedSessionId && old.id !== lastExplicitSessionId) sessions.delete(old.id);
    }
  }

  function syncChildParents() {
    for (const [childId, info] of childParents.entries()) {
      const parentRec = sessions.get(info.parentId);
      if (!parentRec) continue;
      const child = childSessions.get(childId);
      let bot = parentRec.state.bots.get(childId)
        || [...parentRec.state.bots.values()].find((b) => b.childSession === childId);
      const ts = child?.state?.session?.startedAt
        ? new Date(child.state.session.startedAt).toISOString()
        : new Date(info.mtimeMs || now()).toISOString();
      if (!bot) {
        const startEv = normalizeEvent({
          kind: 'bot.start',
          session: parentRec.id,
          host: scope || 'codex',
          id: childId,
          role: info.nickname || info.role || 'subagent',
          type: info.role || 'worker',
          childSession: childId,
          ts,
        });
        if (startEv) applyEvent(parentRec.state, startEv);
        bot = parentRec.state.bots.get(childId);
      } else {
        if ((!bot.role || /^(?:bot|subagent|worker)$/i.test(bot.role)) && info.nickname) {
          bot.role = info.nickname;
        }
        if ((!bot.type || /^subagent$/i.test(bot.type)) && info.role) {
          bot.type = info.role;
        }
        if (!bot.childSession) bot.childSession = childId;
      }
      if (bot && child) {
        if (child.translator?.completed === true && bot.status === 'running') {
          bot.status = 'done';
          bot.endedAt = child.state.session.lastActivityAt || now();
          if (!bot.note && child.state.summary?.lastOutcome) bot.note = child.state.summary.lastOutcome;
        } else if (
          child.translator?.completed === false
          && child.state.session.phase === 'running'
          && bot.status === 'done'
        ) {
          bot.status = 'running';
          bot.endedAt = null;
        }
      }
    }
  }

  function reconcileDefaultSession() {
    defaultReconciled = false;
    if (!scope || !sessions.has('default')) return;
    const defRec = sessions.get('default');
    if (defRec.transcript) return;
    const realSessions = [...sessions.values()]
      .filter((r) => r.id !== 'default' && r.state.rev > 0 && !knownChildren.has(r.id) && belongsToHost(r))
      .sort((a, b) => activity(b) - activity(a));
    if (!realSessions.length) return;
    const target = (focusedSessionId && realSessions.find((r) => r.id === focusedSessionId)) || realSessions[0];
    if (
      defRec.state.board.tasks.length > 0
      && (defRec.state.board.updatedAt || 0) >= (target.state.board.updatedAt || 0)
    ) {
      target.state.board = { ...defRec.state.board };
      target.state.rev = Math.max(target.state.rev, defRec.state.rev);
    }
    defaultReconciled = true;
  }

  function syncFocusedSession() {
    const adapter = getHostAdapter();
    if (typeof adapter?.focusedSession !== 'function') return;
    const fid = sanitizeId(adapter.focusedSession() || '', '');
    focusedSessionId = fid;
    if (!fid || knownChildren.has(fid)) return;
    const rec = sessions.get(fid);
    if (!rec || !rec.transcript) {
      const tNow = now();
      if (fid !== lastFocusedLookupId || tNow - lastFocusedLookupAt >= discoverEveryMs) {
        lastFocusedLookupId = fid;
        lastFocusedLookupAt = tNow;
        const file = adapter.childPath(fid);
        if (file) {
          try {
            attachTranscript(record(fid), file, fs.statSync(file).mtimeMs, adapter);
          } catch {
            // focused transcript vanished
          }
        }
      }
    }
    if (scope) {
      const evFile = path.join(eventsDir(env, scope), `${fid}.ndjson`);
      if (!sessions.get(fid)?.events) {
        try {
          if (fs.existsSync(evFile) && fs.statSync(evFile).isFile()) {
            attachEvents(record(fid), evFile, fs.statSync(evFile).mtimeMs);
          }
        } catch {
          // ignore unreadable event file
        }
      }
    }
  }

  function refresh({ force = false } = {}) {
    const t = now();
    if (force || t - lastDiscover >= discoverEveryMs) {
      lastDiscover = t;
      discover();
    }
    syncFocusedSession();
    for (const rec of sessions.values()) {
      rec.transcript?.tail.poll();
      rec.events?.tail.poll();
      for (const bot of rec.state.bots.values()) {
        if (bot.childSession) ensureChildSession(bot.childSession);
      }
    }
    for (const child of childSessions.values()) {
      child.tail.poll();
    }
    syncChildParents();
    reconcileDefaultSession();
    if (force || t - lastIdleSweepAt >= 60_000) {
      lastIdleSweepAt = t;
      try { sessionWindow.sweepIdle(); } catch { /* fail-open */ }
    }
    if (force || t - extrasAt >= extrasEveryMs) {
      extrasAt = t;
      const mc = ensureMemoryCache(force);
      const pricingCfg = loadPricingConfig(home);
      const appearance = loadAppearance(home);
      extras = {
        hostScope: scope,
        catalogCount: readCatalogCount(home, scope),
        pricingCfg,
        ledger: ledger.summarize(pricingCfg),
        appearanceRev: appearance.rev,
        memory: mc
          ? {
              curated: mc.curated.length,
              superseded: mc.superseded.length,
              inbox: mc.inboxFiles,
              inboxEntries: mc.inboxTotal,
              episodes: mc.episodes.length,
              byType: mc.byType,
              fingerprint: mc.fingerprint,
            }
          : null,
      };
    }
  }

  function activity(rec) {
    let latest = rec.state.session.lastActivityAt ?? rec.mtimeMs ?? 0;
    for (const bot of rec.state.bots.values()) {
      if (!bot.childSession) continue;
      const child = childSessions.get(bot.childSession);
      const cAt = child?.state?.session?.lastActivityAt ?? 0;
      if (cAt > latest) latest = cAt;
    }
    return latest;
  }

  function isHiddenSession(r) {
    if (!r) return true;
    if (knownChildren.has(r.id)) return true;
    if (defaultReconciled && r.id === 'default' && !r.transcript) return true;
    return false;
  }

  function resolveSession(id) {
    if (id && !knownChildren.has(id)) {
      lastExplicitSessionId = id;
      let existing = sessions.get(id);
      if (!existing || !existing.transcript) {
        const adapter = getHostAdapter();
        const file = typeof adapter?.childPath === 'function' ? adapter.childPath(id) : '';
        if (file) {
          try {
            const st = fs.statSync(file);
            if (st.isFile()) {
              existing = record(id);
              attachTranscript(existing, file, st.mtimeMs, adapter);
              existing.transcript?.tail.poll();
            }
          } catch {
            // missing transcript file
          }
        }
      }
      if (scope && !sessions.get(id)?.events) {
        const evFile = path.join(eventsDir(env, scope), `${id}.ndjson`);
        try {
          const st = fs.statSync(evFile);
          if (st.isFile()) {
            const evRec = record(id);
            attachEvents(evRec, evFile, st.mtimeMs);
            evRec.events?.tail.poll();
          }
        } catch {
          // missing event file
        }
      }
    }
    let rec = id ? sessions.get(id) : null;
    if (rec && (!belongsToHost(rec) || isHiddenSession(rec))) rec = null;
    if (!rec && !id && focusedSessionId) {
      const fRec = sessions.get(focusedSessionId);
      if (fRec && fRec.state.rev > 0 && !isHiddenSession(fRec) && belongsToHost(fRec)) {
        rec = fRec;
      }
    }
    if (!rec) {
      rec = [...sessions.values()]
        .filter((r) => r.state.rev > 0 && !isHiddenSession(r) && belongsToHost(r))
        .sort((a, b) => activity(b) - activity(a) || a.id.localeCompare(b.id))[0];
    }
    return rec || null;
  }

  function list() {
    refresh();
    const tNow = now();
    return [...sessions.values()]
      .filter((r) => r.state.rev > 0 && !isHiddenSession(r) && belongsToHost(r))
      .sort((a, b) => activity(b) - activity(a) || a.id.localeCompare(b.id))
      .map((r) => {
        const lastAct = activity(r);
        const isStale = lastAct > 0 && (tNow - lastAct) > staleAfterMs;
        let rawRunning = 0;
        for (const b of r.state.bots.values()) {
          if (b.status === 'running') rawRunning += 1;
        }
        const activeBots = isStale ? 0 : rawRunning;
        const effPhase = rawRunning > 0
          ? (isStale ? 'stale' : (r.state.session.phase === 'idle' ? 'running' : r.state.session.phase))
          : (isStale && r.state.session.phase === 'running' ? 'stale' : r.state.session.phase);
        return {
          id: r.id,
          title: r.state.session.title,
          host: r.state.session.host || scope,
          phase: effPhase,
          lastActivityAt: lastAct,
          activeBots,
          totalBots: r.state.bots.size,
          focused: Boolean(focusedSessionId && r.id === focusedSessionId),
        };
      });
  }

  function filterCapturedForScope(entries = []) {
    if (!scope) return entries;
    return entries.filter((it) => String(it?.agent || '').toLowerCase() === scope);
  }

  function countCaptured(sessionId) {
    if (!sessionId || sessionId === 'none' || sessionId === 'default' || !memCache.inbox.length) return 0;
    const short = sessionId.slice(0, 8).toLowerCase();
    const full = sessionId.toLowerCase();
    let n = 0;
    for (const it of memCache.inbox) {
      if (scope && String(it.agent || '').toLowerCase() !== scope) continue;
      const c = String(it.conv || '').toLowerCase();
      const s = String(it.sessionId || '').toLowerCase();
      if ((c && c === short) || (s && s === full)) n += 1;
    }
    return n;
  }

  function buildChildStatesFor(rec) {
    const map = new Map();
    if (!rec) return map;
    for (const bot of rec.state.bots.values()) {
      if (!bot.childSession) continue;
      const c = childSessions.get(bot.childSession);
      if (c) map.set(bot.childSession, c.state);
    }
    return map;
  }

  function snapshot(id) {
    refresh();
    const pricingCfg = extras.pricingCfg || loadPricingConfig(home);
    const appearance = loadAppearance(home);
    const liveExtras = {
      ...extras,
      pricingCfg,
      ledger: ledger.summarize(pricingCfg),
      appearanceRev: appearance.rev,
    };
    const rec = resolveSession(id);
    if (!rec) {
      const empty = buildSnapshot(createState('none'), { now: now(), extras: liveExtras });
      empty.session.phase = 'empty';
      empty.focusedSessionId = focusedSessionId || '';
      return empty;
    }
    const snap = buildSnapshot(rec.state, {
      now: now(),
      extras: { ...liveExtras, sessionCaptured: countCaptured(rec.id), childStates: buildChildStatesFor(rec) },
    });
    snap.focusedSessionId = focusedSessionId || '';
    return snap;
  }

  function readAutoPromoteSummary() {
    const { config } = loadHooksConfig(env);
    const ap = config.autoPromote || {};
    const cursor = loadCursor(home);
    const queue = loadQueue(home);
    const log = readPromotionLog(home, { limit: 20 });
    const recentPromotions = log.filter((x) => ['create', 'update', 'merge', 'supersede'].includes(x.action)).slice(0, 6);
    const actionCounts = { create: 0, merge: 0, supersede: 0 };
    for (const r of log) {
      if (r.action === 'create') actionCounts.create += 1;
      else if (r.action === 'merge' || r.action === 'update') actionCounts.merge += 1;
      else if (r.action === 'supersede') actionCounts.supersede += 1;
    }
    return {
      enabled: Boolean(ap.enabled),
      mode: ap.mode || 'hybrid',
      decisionTier: config.decisionModel?.provider || 'auto',
      lastRunAtMs: cursor.lastRunAtMs || 0,
      actionCounts,
      recentPromotions,
      pendingQueue: queue.slice(0, 10),
    };
  }

  function summarizePolicy(policy) {
    return {
      mode: policy.mode,
      active: Boolean(policy.active),
      name: policy.name || '',
      version: policy.version || '',
      defaultDomain: policy.defaultDomain || 'global',
      domains: Object.keys(policy.domains || {}).map((code) => ({
        code,
        label: policy.domains[code]?.label || code,
        bizLayerDefault: policy.domains[code]?.bizLayerDefault || 'L2',
      })),
      sliceBudget: policy.sliceBudget,
      sha256: policy.sha256 || '',
      policyError: policy.policyError || '',
    };
  }

  function getMemoryRsi() {
    // Strictly read-only: never invoke refresh()/tail.poll()/sessionWindow.sweepIdle().
    const mc = ensureMemoryCache(false);
    const policy = loadTaxonomyPolicy(memoryDir, { env });
    const safeRoots = memoryDir ? [memoryDir] : [];
    if (!mc) {
      return {
        ok: true,
        policy: summarizePolicy(policy),
        ...buildRsiHealthSummary(memoryDir, { stateDir: home, env, curatedItems: [], episodes: [], policy, roots: safeRoots, now }),
      };
    }
    return {
      ok: true,
      policy: summarizePolicy(policy),
      ...buildRsiHealthSummary(memoryDir, {
        stateDir: home,
        env,
        curatedItems: mc.curated,
        episodes: mc.episodes,
        policy,
        roots: safeRoots,
        now,
      }),
    };
  }

  function memoryOverview(id, { q = '', type = 'all', inboxScope = 'all', domain = '', workspace = '' } = {}) {
    refresh({ force: true });
    const mc = ensureMemoryCache(false);
    const rec = resolveSession(id);
    const autoPromote = readAutoPromoteSummary();
    const sync = getSyncStatus({ storeDir: memoryDir, env });
    const policy = loadTaxonomyPolicy(memoryDir, { env });
    const policySummary = summarizePolicy(policy);
    if (!mc) {
      const emptySummary = buildSessionMemorySummary(rec?.state || createState('none'), [], []);
      return {
        available: false,
        fingerprint: '',
        counts: { curated: 0, byType: { user: 0, feedback: 0, project: 0, reference: 0 }, inboxFiles: 0, inboxEntries: 0 },
        sessionSummary: emptySummary,
        sessionDigest: summaryService.getDigest(emptySummary, []),
        userProfileBaseline: emptySummary.userProfileBaseline,
        autoPromote,
        sync,
        policy: policySummary,
        rsi: buildRsiHealthSummary(memoryDir, { stateDir: home, env, curatedItems: [], episodes: [], policy, roots: memoryDir ? [memoryDir] : [], now }),
        curated: [],
        inbox: [],
      };
    }

    const needle = String(q || '').trim().toLowerCase();
    const wantType = String(type || 'all').toLowerCase();
    const wantDomain = String(domain || '').trim().toUpperCase();
    const wantWs = String(workspace || '').trim().toLowerCase();
    const curated = mc.curated.filter((it) => {
      if (wantType && wantType !== 'all' && it.type !== wantType) return false;
      if (wantDomain && wantDomain !== 'ALL' && String(it.domain || '').toUpperCase() !== wantDomain) return false;
      if (wantWs && wantWs !== 'all' && !String(it.workspace || '').toLowerCase().includes(wantWs)) return false;
      if (!needle) return true;
      return `${it.title} ${it.description} ${it.preview} ${it.id} ${it.domain || ''} ${it.project_id || ''} ${it.workspace || ''} ${(it.tags || []).join(' ')}`.toLowerCase().includes(needle);
    });

    const rawSummary = buildSessionMemorySummary(rec?.state || createState('none'), mc.curated, mc.inbox);
    const summary = scope
      ? { ...rawSummary, capturedEntries: filterCapturedForScope(rawSummary.capturedEntries) }
      : rawSummary;
    const sessionIds = new Set(summary.capturedEntries.map((x) => x.id));
    const inboxPool = inboxScope === 'session' ? mc.inbox.filter((it) => sessionIds.has(it.id)) : mc.inbox;
    const inbox = inboxPool.filter((it) => {
      if (!needle) return true;
      return `${it.title} ${it.preview} ${it.agent} ${it.device || ''} ${it.project} ${it.conv}`.toLowerCase().includes(needle);
    });
    const rsi = buildRsiHealthSummary(memoryDir, {
      stateDir: home,
      env,
      curatedItems: mc.curated,
      episodes: mc.episodes,
      policy,
      roots: memoryDir ? [memoryDir] : [],
      now,
    });

    return {
      available: true,
      fingerprint: mc.fingerprint,
      counts: {
        curated: mc.curated.length,
        superseded: mc.superseded.length,
        byType: mc.byType,
        inboxFiles: mc.inboxFiles,
        inboxEntries: mc.inboxTotal,
        episodes: mc.episodes.length,
      },
      sessionSummary: summary,
      sessionDigest: summaryService.getDigest(summary, mc.curated),
      userProfileBaseline: summary.userProfileBaseline,
      windowStatus: sessionWindow.getWindowStatus(rec?.id || ''),
      episodes: mc.episodes.slice(0, 60),
      superseded: mc.superseded.slice(0, 40),
      autoPromote,
      sync,
      policy: policySummary,
      rsi,
      curated,
      inboxMatched: inbox.length,
      inboxTruncated: inbox.length > 120,
      inbox: inbox.slice(0, 120),
    };
  }

  function listEpisodeItems({ sessionId = '', host = '', limit = 60 } = {}) {
    return listEpisodes(memoryDir, { sessionId, host: host || scope || '', limit });
  }

  function searchMemoryItems({ q = '', type = 'all', domain = '', workspace = '', includeSuperseded = false, limit = 20 } = {}) {
    const types = type && type !== 'all' ? [type] : null;
    return searchIndexedMemory(memoryDir, {
      query: q,
      domain: domain && domain !== 'ALL' ? domain : '',
      workspace: workspace && workspace !== 'all' ? workspace : '',
      stateDir: home,
      env,
      types,
      includeSuperseded: Boolean(includeSuperseded),
      limit,
    });
  }

  function getSessionThoughts(sessionId) {
    const ws = sessionWindow.getWindowStatus(sessionId || focusedSessionId || '');
    return { ok: true, window: ws, thoughts: ws.activeThoughts || [] };
  }

  function recordThoughtVerdict({ memoryId = '', verdict = '', sessionId = '' } = {}) {
    const entry = recordThoughtMetric(home, {
      event: 'thought.feedback',
      memoryId,
      verdict,
      host: scope || 'antigravity',
      sessionId,
      now,
    }, env);
    return { ok: Boolean(entry), entry };
  }

  function memoryItem(itemId) {
    return readMemoryItem(memoryDir, itemId);
  }

  async function summarizeMemory(id, { force = false, lang = 'zh' } = {}) {
    refresh({ force: true });
    const mc = ensureMemoryCache(false);
    const rec = resolveSession(id);
    const curated = mc?.curated || [];
    const inbox = mc?.inbox || [];
    const rawSummary = buildSessionMemorySummary(rec?.state || createState('none'), curated, inbox);
    const summary = scope
      ? { ...rawSummary, capturedEntries: filterCapturedForScope(rawSummary.capturedEntries) }
      : rawSummary;
    return summaryService.generateAiDigest(summary, curated, { force, lang });
  }

  let syncInFlight = null;
  async function finalizeVerifiedBinding(v) {
    const setupRes = setupSync({
      storeDir: memoryDir,
      env,
      remoteUrl: v.remoteUrl,
      repoName: v.repoName,
      syncRole: v.syncRole === 'replica' ? 'replica' : 'primary',
      branch: typeof v.branch === 'string' && v.branch.trim() ? v.branch.trim() : 'main',
      allowLocalRemote: false,
      verification: v,
    });
    if (!setupRes.ok) {
      return {
        ...setupRes,
        status: 'rejected',
        syncStatus: setupRes.status,
      };
    }
    const initialSync = await runSyncWorker(['sync', '--dir', memoryDir, '--json'], { env, timeoutMs: 150_000 });
    const syncOk = Boolean(initialSync.ok);
    refresh({ force: true });
    return {
      ok: syncOk,
      status: 'verified',
      mode: 'github',
      verification: {
        authedLogin: v.authedLogin,
        owner: v.owner,
        repoId: v.repoId,
        slug: v.slug,
        repoName: v.repoName,
        remoteUrl: v.remoteUrl,
        verifiedAt: v.verifiedAt,
        authMethod: v.authMethod,
      },
      initialSync,
      report: initialSync.report,
      qc: initialSync.qc,
      syncStatus: initialSync.status || setupRes.status,
      ...(syncOk ? {} : {
        error: initialSync.error || initialSync.push?.error || initialSync.pull?.error || 'initial sync failed',
        ...(initialSync.blocked || initialSync.push?.blocked ? { blocked: initialSync.blocked || initialSync.push?.blocked } : {}),
      }),
    };
  }

  async function syncMemory(opts = {}) {
    const action = typeof opts?.action === 'string' ? opts.action.trim().toLowerCase() : 'sync';
    if (action === 'auth_start') {
      return deviceAuth.start({
        remoteUrl: typeof opts.remoteUrl === 'string' ? opts.remoteUrl : '',
        createPrivate: opts.createPrivate === true,
        repoName: typeof opts.repoName === 'string' ? opts.repoName : '',
        syncRole: opts.syncRole === 'replica' ? 'replica' : 'primary',
        branch: typeof opts.branch === 'string' && opts.branch.trim() ? opts.branch.trim() : 'main',
        allowOrg: opts.allowOrg === true,
      });
    }
    if (action === 'auth_cancel') {
      return deviceAuth.cancel(typeof opts.challengeId === 'string' ? opts.challengeId : '');
    }
    if (action === 'auth_poll') {
      const challengeId = typeof opts.challengeId === 'string' ? opts.challengeId : '';
      const polled = await deviceAuth.poll(challengeId);
      if (polled?.status !== 'verified') return polled;
      if (syncInFlight) {
        return { ok: false, status: 'busy', error: 'A sync operation is already running — wait a moment and retry.' };
      }
      const consumed = deviceAuth.consumeVerified(challengeId);
      if (!consumed) {
        return { ok: false, status: 'expired', reason: 'challenge-not-found', error: 'Authorization challenge already used or expired.' };
      }
      const runBind = finalizeVerifiedBinding(consumed);
      syncInFlight = runBind;
      try {
        return await runBind;
      } finally {
        if (syncInFlight === runBind) syncInFlight = null;
      }
    }
    if (action === 'auth_confirm') {
      const challengeId = typeof opts.challengeId === 'string' ? opts.challengeId : '';
      const confirmCode = typeof opts.confirmCode === 'string' ? opts.confirmCode : '';
      const confirmed = deviceAuth.confirmGhFallback(challengeId, confirmCode);
      if (confirmed?.status !== 'verified') return confirmed;
      if (syncInFlight) {
        return { ok: false, status: 'busy', error: 'A sync operation is already running — wait a moment and retry.' };
      }
      const consumed = deviceAuth.consumeVerified(challengeId);
      if (!consumed) {
        return { ok: false, status: 'expired', reason: 'challenge-not-found', error: 'Confirmation challenge already used or expired.' };
      }
      const runBind = finalizeVerifiedBinding(consumed);
      syncInFlight = runBind;
      try {
        return await runBind;
      } finally {
        if (syncInFlight === runBind) syncInFlight = null;
      }
    }

    if (syncInFlight) {
      if (action === 'setup') {
        return { ok: false, error: 'A sync operation is already running — wait a moment and retry.', status: getSyncStatus({ storeDir: memoryDir, env }) };
      }
      return syncInFlight;
    }
    const run = (async () => {
      let res;
      if (action === 'setup') {
        if (opts.localOnly === true) {
          const args = [
            'setup',
            '--dir', memoryDir,
            '--role', opts.syncRole === 'replica' ? 'replica' : 'primary',
            '--branch', typeof opts.branch === 'string' && opts.branch.trim() ? opts.branch.trim() : 'main',
            '--local-only',
          ];
          if (typeof opts.repoName === 'string' && opts.repoName.trim()) {
            args.push('--repo', opts.repoName.trim());
          }
          args.push('--json');
          res = await runSyncWorker(args, { env, timeoutMs: 90_000 });
        } else {
          const consumed = typeof opts.challengeId === 'string' && opts.challengeId.trim()
            ? deviceAuth.consumeVerified(opts.challengeId.trim())
            : null;
          if (!consumed) {
            return {
              ok: false,
              reason: 'github-auth-required',
              verificationRequired: true,
              error: 'GitHub authorization code verification is required before binding or changing the sync repository.',
              status: getSyncStatus({ storeDir: memoryDir, env }),
            };
          }
          res = await finalizeVerifiedBinding(consumed);
        }
      } else {
        const safeAction = ['pull', 'push', 'sync'].includes(action) ? action : 'sync';
        res = await runSyncWorker([safeAction, '--dir', memoryDir, '--json'], { env, timeoutMs: 150_000 });
      }
      refresh({ force: true });
      return res;
    })();
    syncInFlight = run;
    try {
      return await run;
    } finally {
      if (syncInFlight === run) syncInFlight = null;
    }
  }

  function getAppearance() {
    return loadAppearance(home);
  }

  function setAppearance(patch = {}) {
    const next = saveAppearance(home, patch);
    extras = { ...extras, appearanceRev: next.rev };
    return next;
  }

  return {
    refresh, list, snapshot, memoryOverview, getMemoryRsi, memoryItem, summarizeMemory, syncMemory,
    listEpisodeItems, searchMemoryItems, getSessionThoughts, recordThoughtVerdict,
    getAppearance, setAppearance, getFocusedSessionId: () => focusedSessionId, sessions,
  };
}
