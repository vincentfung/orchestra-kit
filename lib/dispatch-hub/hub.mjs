// Hub: discovers sessions, tails their sources, and serves snapshots.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { appDataDir, listTranscripts, StepTranslator, transcriptPath } from './antigravity.mjs';
import { applyEvent, buildSnapshot, createState } from './reducer.mjs';
import { eventsDir, homeDir, JsonlTail } from './store.mjs';
import { normalizeEvent, sanitizeId } from './schema.mjs';

import {
  buildSessionMemorySummary,
  getMemoryFingerprint,
  listCurated,
  listInbox,
  readMemoryItem,
} from './memory-reader.mjs';
import { createSummaryService } from './memory-summary.mjs';
import { loadHooksConfig } from '../../skills/team-memory/scripts/team-memory.mjs';
import { loadCursor, loadQueue, readPromotionLog } from '../../skills/team-memory/scripts/auto-promote.mjs';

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
  summaryRunner = null,
} = {}) {
  const sessions = new Map();
  const childSessions = new Map();
  const knownChildren = new Set();
  let lastDiscover = 0;
  let extrasAt = 0;
  let extras = {};
  let memCache = { fingerprint: '', byType: null, curated: [], inboxFiles: 0, inboxTotal: 0, inbox: [] };
  const summaryService = createSummaryService({ env, home, runner: summaryRunner, now });

  function ensureMemoryCache(force = false) {
    const fp = getMemoryFingerprint(memoryDir);
    if (!fp) {
      memCache = { fingerprint: '', byType: null, curated: [], inboxFiles: 0, inboxTotal: 0, inbox: [] };
      return null;
    }
    if (!force && fp.fingerprint === memCache.fingerprint) return memCache;
    const cur = listCurated(memoryDir);
    const inb = listInbox(memoryDir, { limit: 100 });
    memCache = {
      fingerprint: fp.fingerprint,
      byType: cur.byType,
      curated: cur.items,
      inboxFiles: inb.files,
      inboxTotal: inb.totalEntries,
      inbox: inb.items,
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

  function ensureChildSession(childId) {
    if (!childId || !/^[A-Za-z0-9._-]{1,80}$/.test(childId)) return null;
    knownChildren.add(childId);
    if (sessions.has(childId)) sessions.delete(childId);
    let rec = childSessions.get(childId);
    if (!rec) {
      const file = transcriptPath(appDir, childId);
      const translator = new StepTranslator({ sessionId: childId });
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
          rec.state = createState(childId);
        },
      );
      rec = { id: childId, state: createState(childId), tail, translator, file };
      childSessions.set(childId, rec);
    }
    return rec;
  }

  function discover() {
    for (const t of listTranscripts(appDir, { limit: maxSessions + knownChildren.size })) {
      if (knownChildren.has(t.id)) continue;
      attachTranscript(record(t.id), t.file, t.mtimeMs);
    }
    const dir = eventsDir(env);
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
      for (const bot of rec.state.bots.values()) {
        if (bot.childSession) ensureChildSession(bot.childSession);
      }
    }
    for (const child of childSessions.values()) {
      child.tail.poll();
    }
    if (force || t - extrasAt >= extrasEveryMs) {
      extrasAt = t;
      const mc = ensureMemoryCache(force);
      extras = {
        catalogCount: readCatalogCount(home),
        memory: mc
          ? {
              curated: mc.curated.length,
              inbox: mc.inboxFiles,
              inboxEntries: mc.inboxTotal,
              byType: mc.byType,
              fingerprint: mc.fingerprint,
            }
          : null,
      };
    }
  }

  function activity(rec) {
    return rec.state.session.lastActivityAt ?? rec.mtimeMs ?? 0;
  }

  function resolveSession(id) {
    let rec = id ? sessions.get(id) : null;
    if (!rec) {
      rec = [...sessions.values()].filter((r) => r.state.rev > 0).sort((a, b) => activity(b) - activity(a))[0];
    }
    return rec || null;
  }

  function list() {
    refresh();
    return [...sessions.values()]
      .filter((r) => r.state.rev > 0 && !knownChildren.has(r.id))
      .sort((a, b) => activity(b) - activity(a))
      .map((r) => ({
        id: r.id,
        title: r.state.session.title,
        host: r.state.session.host,
        phase: r.state.session.phase,
        lastActivityAt: r.state.session.lastActivityAt,
      }));
  }

  function countCaptured(sessionId) {
    if (!sessionId || sessionId === 'none' || sessionId === 'default' || !memCache.inbox.length) return 0;
    const short = sessionId.slice(0, 8).toLowerCase();
    const full = sessionId.toLowerCase();
    let n = 0;
    for (const it of memCache.inbox) {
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
    const rec = resolveSession(id);
    if (!rec) {
      const empty = buildSnapshot(createState('none'), { now: now(), extras });
      empty.session.phase = 'empty';
      return empty;
    }
    return buildSnapshot(rec.state, {
      now: now(),
      extras: { ...extras, sessionCaptured: countCaptured(rec.id), childStates: buildChildStatesFor(rec) },
    });
  }

  function readAutoPromoteSummary() {
    const { config } = loadHooksConfig(env);
    const ap = config.autoPromote || {};
    const cursor = loadCursor(home);
    const queue = loadQueue(home);
    const log = readPromotionLog(home, { limit: 10 });
    return {
      enabled: Boolean(ap.enabled),
      mode: ap.mode || 'hybrid',
      lastRunAtMs: cursor.lastRunAtMs || 0,
      recentPromotions: log.filter((x) => x.action === 'create' || x.action === 'update').slice(0, 6),
      pendingQueue: queue.slice(0, 10),
    };
  }

  function memoryOverview(id, { q = '', type = 'all', inboxScope = 'all' } = {}) {
    refresh({ force: true });
    const mc = ensureMemoryCache(false);
    const rec = resolveSession(id);
    const autoPromote = readAutoPromoteSummary();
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
        curated: [],
        inbox: [],
      };
    }

    const needle = String(q || '').trim().toLowerCase();
    const wantType = String(type || 'all').toLowerCase();
    const curated = mc.curated.filter((it) => {
      if (wantType && wantType !== 'all' && it.type !== wantType) return false;
      if (!needle) return true;
      return `${it.title} ${it.description} ${it.preview} ${it.id}`.toLowerCase().includes(needle);
    });

    const summary = buildSessionMemorySummary(rec?.state || createState('none'), mc.curated, mc.inbox);
    const sessionIds = new Set(summary.capturedEntries.map((x) => x.id));
    const inboxPool = inboxScope === 'session' ? mc.inbox.filter((it) => sessionIds.has(it.id)) : mc.inbox;
    const inbox = inboxPool.filter((it) => {
      if (!needle) return true;
      return `${it.title} ${it.preview} ${it.agent} ${it.project} ${it.conv}`.toLowerCase().includes(needle);
    });

    return {
      available: true,
      fingerprint: mc.fingerprint,
      counts: {
        curated: mc.curated.length,
        byType: mc.byType,
        inboxFiles: mc.inboxFiles,
        inboxEntries: mc.inboxTotal,
      },
      sessionSummary: summary,
      sessionDigest: summaryService.getDigest(summary, mc.curated),
      userProfileBaseline: summary.userProfileBaseline,
      autoPromote,
      curated,
      inbox: inbox.slice(0, 50),
    };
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
    const summary = buildSessionMemorySummary(rec?.state || createState('none'), curated, inbox);
    return summaryService.generateAiDigest(summary, curated, { force, lang });
  }

  return { refresh, list, snapshot, memoryOverview, memoryItem, summarizeMemory, sessions };
}
