// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Zero-dependency derived local Okapi BM25 + Entity Alias + Recency/Coarse-Date + Confidence index.
// Persists strictly outside ~/.agents/memory/ under $ORCHESTRA_KIT_HOME/memory-index/bm25-index.json.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeText } from './schema.mjs';

export const INDEX_SCHEMA_VERSION = 2;
export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'];
export const BM25_K1 = 1.2;
export const BM25_B = 0.75;

// Lightweight bilingual synonym/alias groups to bridge pure Chinese/English paraphrases without a vector DB.
export const ENTITY_ALIASES = [
  ['dsh', 'deepseekharness', 'deepseek-harness'],
  ['弹窗', '弹出窗口', '抢焦点', '外部浏览器', 'popup'],
  ['staging', '临时目录', '暂存目录'],
  ['同步', 'sync', 'memory-sync'],
  ['端口', 'port'],
  ['超时', 'timeout', '卡住'],
  ['情景', 'episode', 'episodes'],
  ['记忆', 'memory', 'team-memory'],
  ['回滚', 'rollback'],
  ['密钥', 'secret', 'token', '凭证'],
  ['窄窗', '窄侧栏', '322px', 'narrow'],
];

const ALIAS_LOOKUP = new Map();
ENTITY_ALIASES.forEach((group, idx) => {
  const tag = `__alias_${idx}`;
  for (const term of group) {
    ALIAS_LOOKUP.set(String(term).toLowerCase(), tag);
  }
});

function defaultStateDir(env = process.env) {
  if (env.ORCHESTRA_KIT_HOME) return path.resolve(env.ORCHESTRA_KIT_HOME);
  const home = env.HOME || env.USERPROFILE || os.homedir();
  return path.join(home, '.orchestra-kit');
}

export function memoryIndexPath(stateDir = null, env = process.env) {
  const sDir = stateDir ? path.resolve(stateDir) : defaultStateDir(env);
  return path.join(sDir, 'memory-index', 'bm25-index.json');
}

function parseYamlArrayLiteral(val) {
  const trimmed = String(val || '').trim();
  if (!trimmed.startsWith('[') || !trimmed.endsWith(']')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (Array.isArray(parsed)) return parsed.map((x) => String(x).trim()).filter(Boolean);
  } catch {
    // fallback: comma-split inside brackets
  }
  return trimmed
    .slice(1, -1)
    .split(',')
    .map((s) => s.trim().replace(/^["']|["']$/g, ''))
    .filter(Boolean);
}

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseFm(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n');
  const m = text.match(/^\s*---\n([\s\S]*?)\n---\n?/);
  if (!m) return { data: {}, body: text };
  const data = {};
  const lines = m[1].split('\n');
  let activeArrayKey = '';
  for (const line of lines) {
    const itemMatch = /^\s+-\s+(.*)$/.exec(line);
    if (itemMatch && activeArrayKey) {
      const val = itemMatch[1].trim().replace(/^["']|["']$/g, '');
      if (!Array.isArray(data[activeArrayKey])) data[activeArrayKey] = [];
      if (val) data[activeArrayKey].push(val);
      continue;
    }
    const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
    if (!kv || PROTO_KEYS.has(kv[1])) {
      activeArrayKey = '';
      continue;
    }
    const key = kv[1];
    let val = kv[2].trim();
    if (!val) {
      data[key] = [];
      activeArrayKey = key;
      continue;
    }
    activeArrayKey = '';
    const arr = parseYamlArrayLiteral(val);
    if (arr !== null) {
      data[key] = arr;
      continue;
    }
    if (val.startsWith('{') && val.endsWith('}')) {
      try {
        const obj = JSON.parse(val);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
          data[key] = obj;
          continue;
        }
      } catch {
        // leave as string
      }
    }
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    data[key] = val;
  }
  return { data, body: text.slice(m[0].length) };
}

export function tokenizeMixed(text, { expandAliases = true, extraAliases = [] } = {}) {
  const raw = String(text || '');
  const lower = raw.toLowerCase();
  const tokens = [];

  // English / code identifiers: keep full token + kebab/snake/dot/camel parts
  const idMatches = raw.match(/[A-Za-z0-9][A-Za-z0-9._-]{1,}/g) || [];
  for (const id of idMatches) {
    const low = id.toLowerCase();
    tokens.push(low);
    const camelSplit = id
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/[._-]+/g, ' ')
      .toLowerCase()
      .split(/\s+/)
      .filter((p) => p.length >= 2);
    if (camelSplit.length > 1) {
      for (const p of camelSplit) tokens.push(p);
    }
  }

  // CJK 2-grams and 3-grams
  const cjkRuns = lower.match(/[\u4e00-\u9fff]{2,}/g) || [];
  for (const run of cjkRuns) {
    if (run.length <= 6) tokens.push(run);
    for (let i = 0; i <= run.length - 2; i += 1) tokens.push(run.slice(i, i + 2));
    for (let i = 0; i <= run.length - 3; i += 1) tokens.push(run.slice(i, i + 3));
  }

  if (expandAliases) {
    const added = new Set();
    for (const tok of tokens) {
      const tag = ALIAS_LOOKUP.get(tok);
      if (tag) added.add(tag);
    }
    for (const [term, tag] of ALIAS_LOOKUP.entries()) {
      if (/[\u4e00-\u9fff]/.test(term) && lower.includes(term)) added.add(tag);
    }
    for (const ex of Array.isArray(extraAliases) ? extraAliases : []) {
      const clean = String(ex || '').trim().toLowerCase();
      if (clean) {
        tokens.push(clean);
        const tag = ALIAS_LOOKUP.get(clean);
        if (tag) added.add(tag);
      }
    }
    for (const a of added) tokens.push(a);
  }

  return tokens;
}

function endOfPeriodMs(dateStr) {
  const s = String(dateStr || '').trim();
  const ym = /^(\d{4})-(\d{2})$/.exec(s);
  if (ym) {
    const y = Number(ym[1]);
    const m = Number(ym[2]);
    return Date.UTC(y, m, 0, 23, 59, 59, 999);
  }
  const yOnly = /^(\d{4})$/.exec(s);
  if (yOnly) {
    return Date.UTC(Number(yOnly[1]), 11, 31, 23, 59, 59, 999);
  }
  return null;
}

export function computeRecencyFactor({ type = 'project', validFrom = '', asOf = '', updatedAt = '', nowMs = Date.now() } = {}) {
  const halfLifeDays = (type === 'user' || type === 'feedback')
    ? 3650
    : type === 'reference'
      ? 180
      : 90;

  // Prefer explicit exact asOf -> updatedAt -> validFrom
  let refMs = NaN;
  let isCoarse = false;
  if (asOf && /^\d{4}-\d{2}-\d{2}/.test(asOf)) {
    refMs = Date.parse(asOf);
  } else if (updatedAt && /^\d{4}-\d{2}-\d{2}/.test(updatedAt)) {
    refMs = Date.parse(updatedAt);
  } else if (validFrom) {
    const coarse = endOfPeriodMs(validFrom);
    if (coarse != null) {
      refMs = coarse;
      isCoarse = true;
    } else {
      refMs = Date.parse(validFrom);
    }
  }

  if (!Number.isFinite(refMs)) return 0.5;
  const daysAgo = (nowMs - refMs) / 86_400_000;
  if (daysAgo <= 0) return isCoarse ? 0.5 : 1.0;

  if (type === 'user' || type === 'feedback') {
    const slow = 0.5 ** (daysAgo / halfLifeDays);
    return Math.max(0.95, Math.min(1.05, 0.95 + 0.1 * slow));
  }

  const exp = 0.5 ** (daysAgo / halfLifeDays);
  // Coarse date guard: never let a coarse period claim max freshness above neutral 0.5.
  return isCoarse ? Math.min(0.5, exp) : Math.max(0.1, Math.min(1.0, exp));
}

function listMdInDir(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('_'))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

export function computeStoreIndexFingerprint(storeDir) {
  if (!storeDir || !fs.existsSync(storeDir)) return '';
  let count = 0;
  let size = 0;
  let maxMtime = 0;
  const dirs = [
    ...MEMORY_TYPES.map((t) => path.join(storeDir, t)),
    path.join(storeDir, 'archive', 'superseded'),
  ];
  for (const d of dirs) {
    for (const f of listMdInDir(d)) {
      try {
        const st = fs.statSync(f);
        count += 1;
        size += st.size;
        if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      } catch {
        // ignore missing
      }
    }
  }
  return `${INDEX_SCHEMA_VERSION}:${count}:${size}:${Math.trunc(maxMtime)}`;
}

function countWeightedTf({ title, description, entities, aliases, body, id, domain, projectId, workspace, tags }) {
  const tf = Object.create(null);
  let dl = 0;
  const add = (text, weight, extraAliases = []) => {
    const toks = tokenizeMixed(text, { expandAliases: true, extraAliases });
    for (const tok of toks) {
      tf[tok] = (tf[tok] || 0) + weight;
      dl += weight;
    }
  };
  add(`${title} ${description}`, 2.5, aliases);
  add(`${id} ${(entities || []).join(' ')} ${domain || ''} ${projectId || ''} ${workspace || ''} ${(tags || []).join(' ')}`, 2.0);
  add(body, 1.0);
  return { tf, dl };
}

function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(obj)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, fs.readFileSync(tmp));
    fs.rmSync(tmp, { force: true });
  }
}

export function buildMemoryIndex(storeDir, { stateDir = null, env = process.env, persist = true } = {}) {
  const fingerprint = computeStoreIndexFingerprint(storeDir);
  const docs = [];
  const df = Object.create(null);
  const entityMap = Object.create(null);

  const sources = [
    ...MEMORY_TYPES.map((t) => ({ dir: path.join(storeDir, t), defaultType: t, defaultStatus: 'active' })),
    { dir: path.join(storeDir, 'archive', 'superseded'), defaultType: 'project', defaultStatus: 'superseded' },
  ];

  for (const src of sources) {
    for (const file of listMdInDir(src.dir)) {
      let raw;
      let st;
      try {
        st = fs.statSync(file);
        raw = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const { data, body } = parseFm(raw);
      const relPath = path.relative(storeDir, file).split(path.sep).join('/');
      const type = MEMORY_TYPES.includes(String(data.type || '').toLowerCase())
        ? String(data.type).toLowerCase()
        : src.defaultType;
      const statusRaw = String(data.status || src.defaultStatus || 'active').toLowerCase();
      const status = ['active', 'superseded', 'candidate', 'archived'].includes(statusRaw) ? statusRaw : src.defaultStatus;
      const entities = Array.isArray(data.entities) ? data.entities.map((e) => String(e).trim()).filter(Boolean) : [];
      const aliases = Array.isArray(data.aliases) ? data.aliases.map((e) => String(e).trim()).filter(Boolean) : [];
      const provenance = Array.isArray(data.provenance) ? data.provenance.map((e) => String(e).trim()).filter(Boolean) : [];
      const confRaw = Number(data.confidence);
      const confidence = Number.isFinite(confRaw) ? Math.max(0, Math.min(1, confRaw)) : (status === 'superseded' ? 0.55 : 0.85);
      const authority = String(data.authority || (data.sourceAgent === 'auto-promote' ? 'inferred-episode' : 'curated-manual'));
      const title = safeText(data.title || path.basename(file, '.md'), 140);
      const description = safeText(data.description || '', 200);
      const scope = String(data.scope || '');
      const updatedAt = String(data.updatedAt || st.mtime.toISOString());
      const validFrom = String(data.validFrom || '');
      const asOf = String(data.asOf || '');
      const observedAt = String(data.observedAt || '');
      const supersedes = String(data.supersedes || '');
      const supersededBy = String(data.supersededBy || '');
      const workspace = String(data.workspace || '');
      const tags = Array.isArray(data.tags) ? data.tags.map((t) => String(t).trim()).filter(Boolean) : [];
      const domain = String(data.domain || '');
      const projectId = String(data.project_id || data.projectId || '');
      const lcRaw = String(data.lifecycle || (status === 'superseded' ? 'superseded' : 'active')).toLowerCase();
      const lifecycle = ['candidate', 'shadow', 'active', 'deprecated', 'superseded'].includes(lcRaw) ? lcRaw : 'active';
      const revisable = data.revisable === undefined ? true : !(data.revisable === false || String(data.revisable).toLowerCase() === 'false');
      const standardRef = data.standard_ref && typeof data.standard_ref === 'object'
        ? data.standard_ref
        : (data.standardRef && typeof data.standardRef === 'object' ? data.standardRef : null);

      const { tf, dl } = countWeightedTf({ title, description, entities, aliases, body, id: relPath, domain, projectId, workspace, tags });
      for (const tok of Object.keys(tf)) {
        df[tok] = (df[tok] || 0) + 1;
      }
      for (const ent of entities) {
        const key = ent.toLowerCase();
        if (!entityMap[key]) entityMap[key] = [];
        entityMap[key].push(relPath);
      }

      docs.push({
        id: relPath,
        relPath,
        path: file,
        type,
        status,
        lifecycle,
        revisable,
        workspace,
        tags,
        domain,
        project_id: projectId,
        ...(standardRef ? { standard_ref: standardRef } : {}),
        title,
        description,
        snippet: safeText(body.replace(/\s+/g, ' ').trim(), 220),
        scope,
        entities,
        provenance,
        confidence,
        authority,
        validFrom,
        asOf,
        observedAt,
        updatedAt,
        supersedes,
        supersededBy,
        sourceAgent: data.sourceAgent ? String(data.sourceAgent) : null,
        dl,
        tf,
      });
    }
  }

  const totalDocs = docs.length;
  const avgdl = totalDocs > 0 ? docs.reduce((s, d) => s + d.dl, 0) / totalDocs : 1;
  const idf = Object.create(null);
  for (const [tok, count] of Object.entries(df)) {
    idf[tok] = Math.log(1 + (totalDocs - count + 0.5) / (count + 0.5));
  }

  const index = {
    schema: INDEX_SCHEMA_VERSION,
    builtAt: new Date().toISOString(),
    fingerprint,
    totalDocs,
    avgdl,
    idf,
    entityMap,
    docs,
  };

  if (persist) {
    try {
      writeJsonAtomic(memoryIndexPath(stateDir, env), index);
    } catch {
      // fail open: index is strictly derived and rebuildable
    }
  }
  return index;
}

export function loadOrBuildIndex(storeDir, { stateDir = null, env = process.env } = {}) {
  if (!storeDir || !fs.existsSync(storeDir)) {
    return { schema: INDEX_SCHEMA_VERSION, fingerprint: '', totalDocs: 0, avgdl: 1, idf: {}, entityMap: {}, docs: [] };
  }
  const fp = computeStoreIndexFingerprint(storeDir);
  const file = memoryIndexPath(stateDir, env);
  try {
    const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
    const valid = cached
      && cached.schema === INDEX_SCHEMA_VERSION
      && cached.fingerprint === fp
      && Array.isArray(cached.docs)
      && cached.idf && typeof cached.idf === 'object' && !Array.isArray(cached.idf)
      && Number.isFinite(cached.avgdl) && cached.avgdl > 0
      && cached.docs.every((d) => d && typeof d.id === 'string' && d.tf && typeof d.tf === 'object' && !Array.isArray(d.tf));
    if (valid) {
      return cached;
    }
  } catch {
    // missing or corrupt cache -> rebuild cleanly
  }
  return buildMemoryIndex(storeDir, { stateDir, env, persist: true });
}

function bm25Score(queryTokens, tf, dl, avgdl, idf) {
  let score = 0;
  const seen = new Set();
  for (const tok of queryTokens) {
    if (seen.has(tok)) continue;
    seen.add(tok);
    const freq = tf[tok] || 0;
    if (!freq) continue;
    const w = idf[tok] || 0.25;
    score += w * ((freq * (BM25_K1 + 1)) / (freq + BM25_K1 * (1 - BM25_B + (BM25_B * dl) / (avgdl || 1))));
  }
  return score;
}

function entityJaccard(qEnts, dEnts) {
  if (!qEnts.length || !dEnts.length) return 0;
  const a = new Set(qEnts.map((x) => x.toLowerCase()));
  const b = new Set(dEnts.map((x) => x.toLowerCase()));
  let inter = 0;
  for (const x of a) if (b.has(x)) inter += 1;
  if (!inter) return 0;
  return inter / (a.size + b.size - inter);
}

export function searchIndexedMemory(storeDir, {
  query = '',
  entities = [],
  project = '',
  domain = '',
  projectId = '',
  project_id = '',
  workspace = '',
  stateDir = null,
  env = process.env,
  types = null,
  includeSuperseded = false,
  includeArchived = false,
  includeDeprecated = false,
  limit = 10,
  now = () => Date.now(),
} = {}) {
  const startMs = now();
  const idx = loadOrBuildIndex(storeDir, { stateDir, env });
  const qTokens = tokenizeMixed(query, { expandAliases: true });
  const qSet = new Set(qTokens);
  const qEntities = Array.isArray(entities) && entities.length
    ? entities
    : String(query || '').match(/[A-Za-z0-9][A-Za-z0-9._-]{2,}/g) || [];
  const wantTypes = Array.isArray(types) && types.length ? new Set(types.map((t) => String(t).toLowerCase())) : null;
  const projLow = String(project || '').trim().toLowerCase();
  const domLow = String(domain || '').trim().toLowerCase();
  const pidLow = String(project_id || projectId || '').trim().toLowerCase();
  const wsLow = String(workspace || '').trim().toLowerCase();

  // Compute theoretical max BM25 for this query (self-match with typical doc length) so normScore is in [0, 1].
  const selfTf = Object.create(null);
  for (const tok of qTokens) selfTf[tok] = 2.5;
  const bm25Max = Math.max(bm25Score(qTokens, selfTf, idx.avgdl || 1, idx.avgdl || 1, idx.idf), 1e-6);

  const hits = [];
  const nowMs = now();
  for (const doc of idx.docs) {
    if (!includeSuperseded && doc.status === 'superseded') continue;
    if (!includeArchived && doc.status === 'archived') continue;
    if (!includeDeprecated && doc.lifecycle === 'deprecated') continue;
    if (wantTypes && !wantTypes.has(doc.type)) continue;

    const rawBm25 = qTokens.length ? bm25Score(qTokens, doc.tf, doc.dl, idx.avgdl, idx.idf) : 0;
    const bm25Norm = Math.max(0, Math.min(1, rawBm25 / bm25Max));
    const entScore = entityJaccard(qEntities, doc.entities || []);
    const docDomLow = String(doc.domain || '').toLowerCase();
    const docPidLow = String(doc.project_id || '').toLowerCase();
    const docWsLow = String(doc.workspace || '').toLowerCase();
    const domMatch = Boolean(domLow && docDomLow && docDomLow === domLow);
    const pidMatch = Boolean(pidLow && docPidLow && docPidLow === pidLow);
    const wsMatch = Boolean(wsLow && docWsLow && (docWsLow === wsLow || docWsLow.includes(wsLow)));
    const projMatch = Boolean(projLow && (
      doc.scope.toLowerCase().includes(projLow)
      || doc.id.toLowerCase().includes(projLow)
      || docWsLow.includes(projLow)
      || (doc.entities || []).some((e) => e.toLowerCase() === projLow)
    ));

    if (qTokens.length && bm25Norm <= 0.01 && entScore <= 0) continue;
    if (!qTokens.length && !entScore && !projMatch && !domMatch && !pidMatch && !wsMatch) continue;

    const recency = computeRecencyFactor({
      type: doc.type,
      validFrom: doc.validFrom,
      asOf: doc.asOf,
      updatedAt: doc.updatedAt,
      nowMs,
    });
    const confVal = doc.confidence != null && Number.isFinite(Number(doc.confidence))
      ? Math.max(0, Math.min(1, Number(doc.confidence)))
      : 0.75;
    const confFactor = 0.7 + 0.3 * confVal;
    const lifecycleFactor = doc.lifecycle === 'shadow' ? 0.9 : 1.0;
    const contextBoost = (projMatch ? 0.12 : 0) + (domMatch ? 0.15 : 0) + (pidMatch ? 0.18 : 0) + (wsMatch ? 0.10 : 0);
    const rawCombined = Math.min(1, bm25Norm + entScore * 0.25 + contextBoost);
    const finalScore = Number(Math.min(1, rawCombined * (0.85 + 0.15 * recency) * confFactor * lifecycleFactor).toFixed(4));

    const matchTags = [];
    if (bm25Norm > 0.01) matchTags.push(`BM25 ${bm25Norm.toFixed(2)}`);
    if (entScore > 0) matchTags.push('实体');
    if (projMatch || wsMatch) matchTags.push('项目');
    if (domMatch) matchTags.push('域');
    if (pidMatch) matchTags.push('编号');
    if (doc.lifecycle === 'shadow') matchTags.push('灰度');
    if (doc.status === 'superseded') matchTags.push('已取代');
    else if (doc.type === 'feedback') matchTags.push('规则');

    const matched = [];
    for (const tok of qSet) {
      if (doc.tf[tok]) matched.push(tok);
      if (matched.length >= 12) break;
    }

    hits.push({
      id: doc.id,
      relPath: doc.relPath,
      path: doc.path,
      scope: doc.type,
      type: doc.type,
      status: doc.status,
      lifecycle: doc.lifecycle || 'active',
      revisable: doc.revisable !== false,
      workspace: doc.workspace || '',
      tags: doc.tags || [],
      domain: doc.domain || '',
      project_id: doc.project_id || '',
      ...(doc.standard_ref ? { standard_ref: doc.standard_ref } : {}),
      title: doc.title,
      description: doc.description,
      snippet: doc.snippet,
      updatedAt: doc.updatedAt,
      validFrom: doc.validFrom,
      asOf: doc.asOf,
      observedAt: doc.observedAt,
      sourceAgent: doc.sourceAgent,
      confidence: doc.confidence,
      authority: doc.authority,
      entities: doc.entities,
      provenance: doc.provenance,
      supersedes: doc.supersedes,
      supersededBy: doc.supersededBy,
      score: finalScore,
      bm25Norm: Number(bm25Norm.toFixed(4)),
      entityScore: Number(entScore.toFixed(4)),
      recency: Number(recency.toFixed(4)),
      matchTags,
      matched,
    });
  }

  hits.sort((a, b) => b.score - a.score || String(b.asOf || b.updatedAt || '').localeCompare(String(a.asOf || a.updatedAt || '')));
  return {
    items: limit > 0 ? hits.slice(0, limit) : hits,
    metrics: {
      totalDocs: idx.totalDocs,
      matchedDocs: hits.length,
      latencyMs: Math.max(0, now() - startMs),
      fallback: false,
    },
  };
}

/**
 * Round-robin fusion across multiple retrieval arms (e.g. BM25, Entity, Project/Recency).
 * Guarantees each arm's top hits reach the LLM consolidation candidate window so
 * synonymous twins with low lexical overlap are never crowded out by rank averaging.
 */
export function interleaveFusion(armLists = [], { limit = 8 } = {}) {
  const ordered = [];
  const seen = new Set();
  const armRanks = new Map();
  const maxLen = armLists.reduce((m, list) => Math.max(m, Array.isArray(list) ? list.length : 0), 0);

  for (let r = 0; r < maxLen; r += 1) {
    for (let armIdx = 0; armIdx < armLists.length; armIdx += 1) {
      const list = armLists[armIdx];
      if (!Array.isArray(list) || r >= list.length) continue;
      const item = list[r];
      const key = item?.id || item?.relPath;
      if (!key) continue;
      if (!armRanks.has(key)) armRanks.set(key, {});
      armRanks.get(key)[`arm_${armIdx}`] = r + 1;
      if (seen.has(key)) continue;
      seen.add(key);
      ordered.push({ ...item, armRanks: armRanks.get(key) });
      if (limit > 0 && ordered.length >= limit) return ordered;
    }
  }
  return ordered;
}
