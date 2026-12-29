// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Lightweight proactive Thoughts engine (strictly hot-path safe: Tier 0 local index only,
// zero CLI spawning, zero plaintext stored in metrics.jsonl).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { searchIndexedMemory } from './memory-index.mjs';
import { redact, safeText } from './schema.mjs';

export const DEFAULT_THOUGHTS_CONFIG = {
  enabled: true,
  minRequestWords: 5,
  minRequestCjkChars: 8,
  scoreThreshold: 0.78,
  confidenceThreshold: 0.80,
  maxPerMoment: 2,
};

const VALID_VERDICTS = new Set(['used', 'all_clear', 'known', 'outdated']);
const SLASH_OR_URL_RE = /(?:^|\s)\/[\w:.-]+|https?:\/\/\S+/g;

function defaultStateDir(env = process.env) {
  if (env.ORCHESTRA_KIT_HOME) return path.resolve(env.ORCHESTRA_KIT_HOME);
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, '.orchestra-kit');
}

export function metricsFilePath(stateDir = null, env = process.env) {
  const sDir = stateDir ? path.resolve(stateDir) : defaultStateDir(env);
  return path.join(sDir, 'memory-index', 'metrics.jsonl');
}

export function normalizeThoughtsConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_THOUGHTS_CONFIG;
  const num = (v, fb, min, max) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fb;
    return Math.min(max, Math.max(min, n));
  };
  return {
    enabled: r.enabled !== undefined ? Boolean(r.enabled) : d.enabled,
    minRequestWords: Math.trunc(num(r.minRequestWords, d.minRequestWords, 1, 50)),
    minRequestCjkChars: Math.trunc(num(r.minRequestCjkChars, d.minRequestCjkChars, 2, 100)),
    scoreThreshold: num(r.scoreThreshold, d.scoreThreshold, 0.1, 1.0),
    confidenceThreshold: num(r.confidenceThreshold, d.confidenceThreshold, 0.1, 1.0),
    maxPerMoment: Math.trunc(num(r.maxPerMoment, d.maxPerMoment, 1, 5)),
  };
}

export function meetsInputGate(text, config = DEFAULT_THOUGHTS_CONFIG) {
  const cfg = normalizeThoughtsConfig(config);
  const cleaned = String(text || '').replace(SLASH_OR_URL_RE, ' ').trim();
  if (!cleaned) return false;
  const asciiWords = cleaned.match(/[A-Za-z0-9][A-Za-z0-9._'-]*/g) || [];
  if (asciiWords.length >= cfg.minRequestWords) return true;
  const cjkChars = cleaned.match(/[\u4e00-\u9fff]/g) || [];
  if (cjkChars.length >= cfg.minRequestCjkChars) return true;
  return false;
}

export function recordThoughtMetric(stateDir, {
  event = 'thought.emit',
  memoryId = '',
  score = 0,
  verdict = '',
  host = '',
  sessionId = '',
  now = () => Date.now(),
} = {}, env = process.env) {
  const cleanId = safeText(String(memoryId || ''), 160);
  if (!cleanId) return null;
  if (event === 'thought.feedback' && !VALID_VERDICTS.has(verdict)) return null;
  const entry = {
    ts: new Date(now()).toISOString(),
    event,
    memoryId: cleanId,
    score: Number.isFinite(Number(score)) ? Number(Number(score).toFixed(4)) : 0,
    ...(verdict ? { verdict } : {}),
    ...(host ? { host: safeText(String(host), 32) } : {}),
    ...(sessionId ? { session: safeText(String(sessionId).slice(0, 12), 16) } : {}),
  };
  const file = metricsFilePath(stateDir, env);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // fail open: metrics never break execution
  }
  return entry;
}

export function getOutdatedCounts(stateDir, env = process.env) {
  const file = metricsFilePath(stateDir, env);
  const counts = new Map();
  let text = '';
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return counts;
  }
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const obj = JSON.parse(trimmed);
      if (obj?.event === 'thought.feedback' && obj?.memoryId) {
        if (obj.verdict === 'outdated') {
          counts.set(obj.memoryId, (counts.get(obj.memoryId) || 0) + 1);
        } else if (obj.verdict === 'used' || obj.verdict === 'known' || obj.verdict === 'all_clear') {
          counts.set(obj.memoryId, 0);
        }
      }
    } catch {
      // skip malformed line
    }
  }
  return counts;
}

function buildSourceLabel(hit) {
  const datePart = String(hit.asOf || hit.validFrom || hit.updatedAt || '').slice(0, 10) || 'history';
  const scopePart = hit.scope && hit.scope !== 'global' ? hit.scope : '';
  const parts = [datePart, scopePart, hit.type].filter(Boolean);
  return parts.join(' · ');
}

let nextThoughtSeq = 1;

export function evaluateThoughts({
  storeDir = '',
  stateDir = null,
  env = process.env,
  query = '',
  entities = [],
  project = '',
  host = '',
  sessionId = '',
  sentMemoryIds = null,
  setAsideIds = null,
  config = DEFAULT_THOUGHTS_CONFIG,
  recordEmit = false,
  now = () => Date.now(),
} = {}) {
  const cfg = normalizeThoughtsConfig(config);
  if (!cfg.enabled || !storeDir || !fs.existsSync(storeDir)) return [];
  if (!meetsInputGate(query, cfg)) return [];

  const sentSet = sentMemoryIds instanceof Set ? sentMemoryIds : new Set(sentMemoryIds || []);
  const asideSet = setAsideIds instanceof Set ? setAsideIds : new Set(setAsideIds || []);
  const outdatedMap = getOutdatedCounts(stateDir, env);

  // Hot-path strictly Tier 0: zero CLI calls, local derived BM25 + entity index only.
  const { items } = searchIndexedMemory(storeDir, {
    query,
    entities,
    project,
    stateDir,
    env,
    includeSuperseded: false,
    limit: 8,
    now,
  });

  const emitted = [];
  for (const hit of items) {
    if (emitted.length >= cfg.maxPerMoment) break;
    if (hit.status === 'superseded' || hit.status === 'archived') continue;
    if (sentSet.has(hit.id) || asideSet.has(hit.id)) continue;
    // Auto-mute records marked outdated >= 2 times until reviewed
    if ((outdatedMap.get(hit.id) || 0) >= 2) continue;

    const conf = Number.isFinite(Number(hit.confidence)) ? Number(hit.confidence) : 0.75;
    if (hit.score < cfg.scoreThreshold || conf < cfg.confidenceThreshold) continue;

    const isRule = hit.type === 'feedback' || hit.type === 'user' || hit.authority === 'explicit-user';
    const thought = {
      id: nextThoughtSeq++,
      kind: isRule ? 'rule' : 'precedent',
      label: isRule ? '避坑规则' : '历史先例',
      confidence: Number(conf.toFixed(2)),
      score: Number(hit.score.toFixed(2)),
      title: safeText(redact(hit.title || ''), 100),
      text: safeText(redact(hit.snippet || hit.description || hit.title || ''), 240),
      sourceLabel: buildSourceLabel(hit),
      provenanceId: hit.relPath || hit.id,
      verdict: '',
    };
    emitted.push(thought);
    if (recordEmit) {
      recordThoughtMetric(stateDir, {
        event: 'thought.emit',
        memoryId: thought.provenanceId,
        score: thought.score,
        host,
        sessionId,
        now,
      }, env);
    }
  }
  return emitted;
}
