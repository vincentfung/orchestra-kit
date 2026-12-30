// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Read-only reader for the universal cross-agent shared memory store (~/.agents/memory).
// Parses curated records and multi-format inbox logs with secret redaction and strict
// path confinement inside the memory root.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isConstitutionalRecord } from './memory-rsi.mjs';
import { redact, safeText } from './schema.mjs';

const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export const MEMORY_TYPES = ['user', 'feedback', 'project', 'reference'];
const ALLOWED_ROOTS = new Set([...MEMORY_TYPES, 'inbox']);
const ENTRY_HEADER_RE = /^##\s+time=([^\s|]+)(.*)$/gm;

export function parseFrontmatter(text) {
  const norm = String(text ?? '').replace(/\r\n/g, '\n');
  if (!norm.startsWith('---\n')) return { data: {}, body: norm };
  const end = norm.indexOf('\n---', 4);
  if (end === -1) return { data: {}, body: norm };
  const after = norm.slice(end + 4);
  if (after && !after.startsWith('\n')) return { data: {}, body: norm };
  const data = {};
  for (const line of norm.slice(4, end).split('\n')) {
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line.trim());
    if (!m || PROTO_KEYS.has(m[1])) continue;
    let val = m[2].trim();
    if (val.startsWith('[') && val.endsWith(']')) {
      try {
        const arr = JSON.parse(val);
        if (Array.isArray(arr)) {
          data[m[1]] = arr.filter((x) => typeof x === 'string' || typeof x === 'number').map((x) => String(x).trim()).filter(Boolean);
          continue;
        }
      } catch {
        data[m[1]] = val.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
        continue;
      }
    }
    if (val.startsWith('{') && val.endsWith('}')) {
      try {
        const obj = JSON.parse(val);
        if (obj && typeof obj === 'object' && !Array.isArray(obj)) { data[m[1]] = obj; continue; }
      } catch {
        // leave as string
      }
    }
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    data[m[1]] = val;
  }
  return { data, body: after.replace(/^\n+/, '') };
}

function walkMdFiles(dir, out = []) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    if (e.name.startsWith('_')) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkMdFiles(full, out);
    else if (e.isFile() && e.name.endsWith('.md')) out.push(full);
  }
  return out;
}

function listTopMd(dir) {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md') && !e.name.startsWith('_'))
      .map((e) => path.join(dir, e.name));
  } catch {
    return [];
  }
}

export function getMemoryFingerprint(memoryDir) {
  if (!memoryDir || !fs.existsSync(memoryDir)) return null;
  const byType = {};
  let curated = 0;
  let totalSize = 0;
  let maxMtime = 0;

  const inspectFile = (f) => {
    try {
      const st = fs.statSync(f);
      totalSize += st.size;
      if (st.mtimeMs > maxMtime) maxMtime = st.mtimeMs;
      return st;
    } catch {
      return null;
    }
  };

  inspectFile(path.join(memoryDir, 'MEMORY.md'));
  let taxHash = '';
  const taxFile = path.join(memoryDir, 'taxonomy.json');
  if (inspectFile(taxFile)) {
    try { taxHash = createHash('sha256').update(fs.readFileSync(taxFile)).digest('hex').slice(0, 8); } catch { taxHash = ''; }
  }
  for (const type of MEMORY_TYPES) {
    const files = listTopMd(path.join(memoryDir, type));
    byType[type] = files.length;
    curated += files.length;
    for (const f of files) inspectFile(f);
  }

  const inboxFiles = walkMdFiles(path.join(memoryDir, 'inbox'));
  for (const f of inboxFiles) inspectFile(f);

  const epDir = path.join(memoryDir, 'episodes');
  let episodeFiles = 0;
  if (fs.existsSync(epDir)) {
    const walkJ = (dir) => {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const e of entries) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) walkJ(full);
        else if (e.isFile() && e.name.endsWith('.jsonl')) {
          episodeFiles += 1;
          inspectFile(full);
        }
      }
    };
    walkJ(epDir);
  }

  return {
    curated,
    byType,
    inboxFiles: inboxFiles.length,
    episodeFiles,
    fingerprint: `${curated}:${inboxFiles.length}:${episodeFiles}:${totalSize}:${Math.trunc(maxMtime)}:${taxHash}`,
  };
}

function firstMeaningfulLine(body, { skipBoilerplate = false } = {}) {
  for (const raw of String(body || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === '---' || line.startsWith('<!--')) continue;
    if (skipBoilerplate && /^#\s*原始日志/.test(line)) continue;
    return line.replace(/^#+\s*/, '').trim();
  }
  return '';
}

function bodyPreviewText(body, max = 160, { skipBoilerplate = false } = {}) {
  const lines = [];
  for (const raw of String(body || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line === '---' || line.startsWith('<!--')) continue;
    if (skipBoilerplate && /^#\s*原始日志/.test(line)) continue;
    lines.push(line.replace(/^#+\s*/, ''));
    if (lines.join(' ').length > max * 2) break;
  }
  return safeText(lines.join(' '), max);
}

export function listCuratedConflicts(memoryDir) {
  const conflicts = [];
  if (!memoryDir || !fs.existsSync(memoryDir)) return conflicts;
  for (const type of MEMORY_TYPES) {
    const dir = path.join(memoryDir, type);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isFile() && /\.conflict-[^/\\]+\.md$/i.test(e.name)) {
          conflicts.push(`${type}/${e.name}`);
        }
      }
    } catch {
      // ignore unreadable dir
    }
  }
  return conflicts.sort();
}

export function listCurated(memoryDir) {
  const byType = { user: 0, feedback: 0, project: 0, reference: 0 };
  const items = [];
  if (!memoryDir || !fs.existsSync(memoryDir)) return { byType, items };

  for (const type of MEMORY_TYPES) {
    const files = listTopMd(path.join(memoryDir, type));
    byType[type] = files.length;
    for (const file of files) {
      try {
        const st = fs.statSync(file);
        const raw = fs.readFileSync(file, 'utf8');
        const { data, body } = parseFrontmatter(raw);
        const id = `${type}/${path.basename(file)}`;
        const updatedAt = data.updatedAt || st.mtime.toISOString();
        const parsedMs = Date.parse(updatedAt);
        const status = String(data.status || 'active').toLowerCase();
        const confNum = Number(data.confidence);
        items.push({
          id,
          type,
          status,
          ...(Number.isFinite(confNum) ? { confidence: confNum } : {}),
          ...(data.authority ? { authority: String(data.authority) } : {}),
          ...(data.validFrom ? { validFrom: String(data.validFrom) } : {}),
          ...(data.asOf ? { asOf: String(data.asOf) } : {}),
          ...(data.supersedes ? { supersedes: String(data.supersedes) } : {}),
          ...(data.supersededBy ? { supersededBy: String(data.supersededBy) } : {}),
          ...(data.workspace ? { workspace: String(data.workspace) } : {}),
          ...(Array.isArray(data.tags) ? { tags: data.tags } : {}),
          ...(data.domain ? { domain: String(data.domain) } : {}),
          ...(data.project_id || data.projectId ? { project_id: String(data.project_id || data.projectId) } : {}),
          ...(data.lifecycle ? { lifecycle: String(data.lifecycle) } : {}),
          ...(data.revisable !== undefined ? { revisable: !(data.revisable === false || String(data.revisable).toLowerCase() === 'false') } : {}),
          locked: isConstitutionalRecord(data),
          ...(data.standard_ref && typeof data.standard_ref === 'object'
            ? { standard_ref: data.standard_ref }
            : (data.standardRef && typeof data.standardRef === 'object' ? { standard_ref: data.standardRef } : {})),
          title: safeText(data.title || firstMeaningfulLine(body) || path.basename(file, '.md'), 120),
          description: safeText(data.description || '', 160),
          updatedAt,
          updatedAtMs: Number.isFinite(parsedMs) ? parsedMs : st.mtimeMs,
          preview: bodyPreviewText(body, 160),
          sizeBytes: st.size,
        });
      } catch {
        // skip unreadable file
      }
    }
  }

  items.sort((a, b) => b.updatedAtMs - a.updatedAtMs || a.title.localeCompare(b.title));
  return { byType, items };
}

function parseHeaderFields(tail = '') {
  const fields = {};
  for (const seg of String(tail || '').split('|')) {
    const t = seg.trim();
    const eq = t.indexOf('=');
    if (eq <= 0) continue;
    const k = t.slice(0, eq).trim().toLowerCase();
    const v = t.slice(eq + 1).trim();
    if (k && v) fields[k] = v;
  }
  return fields;
}

const NOT_DEVICE_WORDS = new Set([
  'daily', 'notes', 'note', 'summary', 'log', 'logs', 'inbox', 'draft', 'bug', 'bugs',
  'general', 'default', 'session', 'sessions', 'misc', 'auto', 'manual', 'sync', 'qc',
]);

function isLikelyDevice(cand = '') {
  const s = String(cand || '').trim();
  if (s.length < 4 || s.length > 36) return false;
  if (!/^[a-z0-9][a-z0-9-]{2,34}[a-z0-9]$/i.test(s)) return false;
  const lower = s.toLowerCase();
  if (NOT_DEVICE_WORDS.has(lower)) return false;
  if (!lower.includes('-')) return false;
  const parts = lower.split('-').filter(Boolean);
  if (parts.length < 2) return false;
  if (parts.every((p) => NOT_DEVICE_WORDS.has(p))) return false;
  return true;
}

function extractDeviceFromRel(rel = '', agent = '') {
  const base = path.basename(String(rel || ''), '.md');
  const ag = String(agent || '').trim();
  if (ag && base.toLowerCase().startsWith(`${ag.toLowerCase()}-`)) {
    let rest = base.slice(ag.length + 1);
    const hadNotes = /-notes$/i.test(rest);
    if (hadNotes) rest = rest.replace(/-notes$/i, '');
    if ((hadNotes || ag.toLowerCase() === 'sync-qc' || isLikelyDevice(rest)) && isLikelyDevice(rest)) {
      return safeText(rest, 40);
    }
  }
  const sq = /^sync-qc-(.+?)(?:-notes)?$/i.exec(base);
  if (sq && isLikelyDevice(sq[1])) return safeText(sq[1], 40);
  const gm = /^[a-z0-9]+-([a-z0-9][a-z0-9-]{3,35})-notes$/i.exec(base);
  if (gm && isLikelyDevice(gm[1])) return safeText(gm[1], 40);
  return '';
}

function classifyInboxKind({ agent = '', project = '', title = '', preview = '', body = '' } = {}) {
  if (
    /^\[BUG\]/i.test(title)
    || /^(?:-\s*)?\[BUG\]/im.test(preview)
    || /^(?:-\s*)?\[BUG\]/im.test(body)
    || /^sync-qc$/i.test(agent)
    || /memory-sync-bug/i.test(project)
  ) {
    return 'bug';
  }
  return 'note';
}

function splitFormatA(normText, rel, fallbackMs) {
  const matches = [...normText.matchAll(ENTRY_HEADER_RE)];
  if (!matches.length) return null;

  const dateFolder = rel.split('/')[1] || '';
  const entries = [];
  for (let i = 0; i < matches.length; i += 1) {
    const m = matches[i];
    const fields = parseHeaderFields(m[2]);
    if (!fields.agent) continue;
    const start = m.index + m[0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index : normText.length;
    const block = normText.slice(start, end).trim();

    let project = '';
    let conv = (fields.task || '').trim();
    let ask = '';
    let outcome = '';
    const extra = [];
    for (const line of block.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const metaLine = /^project:\s*([^|]+?)\s*\|\s*conv:\s*([^\s|]+)/i.exec(trimmed);
      if (metaLine) {
        project = metaLine[1].trim();
        conv = metaLine[2].trim() || conv;
        continue;
      }
      if (/^ask:\s*/i.test(trimmed)) {
        ask = trimmed.replace(/^ask:\s*/i, '').trim();
        continue;
      }
      if (/^outcome:\s*/i.test(trimmed)) {
        outcome = trimmed.replace(/^outcome:\s*/i, '').trim();
        continue;
      }
      extra.push(trimmed);
    }

    const ts = m[1].trim();
    const tsParsed = Date.parse(ts);
    const agent = safeText(fields.agent, 40);
    const role = safeText(fields.role || '', 40);
    const device = safeText(fields.device || extractDeviceFromRel(rel, agent), 40);
    const sessionFull = safeText(fields.session || '', 80);
    if (sessionFull) conv = sessionFull.slice(0, 8);
    const entryTitle = safeText(ask || outcome || extra[0] || `${agent} note`, 140);
    const entryPreview = safeText(outcome || extra.join(' ') || ask, 200);
    const entryProject = safeText(project, 80);
    const kind = classifyInboxKind({ agent, project: entryProject, title: entryTitle, preview: entryPreview, body: block });
    entries.push({
      id: `${rel}#${i}`,
      file: rel,
      ts,
      tsMs: Number.isFinite(tsParsed) ? tsParsed : fallbackMs,
      date: /^\d{4}-\d{2}-\d{2}$/.test(dateFolder) ? dateFolder : ts.slice(0, 10),
      agent,
      role,
      kind,
      ...(device ? { device } : {}),
      ...(sessionFull ? { sessionId: sessionFull } : {}),
      conv: safeText(conv, 40),
      project: entryProject,
      title: entryTitle,
      preview: entryPreview,
      rawBlock: `${m[0]}\n${block}`,
    });
  }
  return entries.length ? entries : null;
}

export function listInbox(memoryDir, { limit = 60 } = {}) {
  const inboxDir = path.join(memoryDir || '', 'inbox');
  if (!memoryDir || !fs.existsSync(inboxDir)) return { files: 0, totalEntries: 0, items: [] };

  const files = walkMdFiles(inboxDir);
  const all = [];
  for (const file of files) {
    try {
      const st = fs.statSync(file);
      const rel = path.relative(memoryDir, file).split(path.sep).join('/');
      const norm = fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n');
      const multi = splitFormatA(norm, rel, st.mtimeMs);
      if (multi) {
        for (const e of multi) {
          const { rawBlock: _drop, ...summary } = e;
          all.push(summary);
        }
        continue;
      }

      const { data, body } = parseFrontmatter(norm);
      const dateFolder = rel.split('/')[1] || '';
      const sessionFull = String(data.session || '').trim();
      const cwd = String(data.cwd || '').trim();
      const fBase = path.basename(file, '.md');
      const fallbackTool = fBase.toLowerCase().startsWith('sync-qc-') ? 'sync-qc' : (fBase.split('-')[0] || 'agent');
      const fAgent = safeText(data.tool || fallbackTool, 40);
      const fDevice = safeText(data.device || extractDeviceFromRel(rel, fAgent), 40);
      const fProject = safeText(cwd ? path.basename(cwd.replace(/[\\/]+$/, '')) : '', 80);
      const fTitle = safeText(firstMeaningfulLine(body, { skipBoilerplate: true }) || path.basename(file, '.md'), 140);
      const fPreview = bodyPreviewText(body, 200, { skipBoilerplate: true });
      const fKind = classifyInboxKind({ agent: fAgent, project: fProject, title: fTitle, preview: fPreview, body });
      all.push({
        id: rel,
        file: rel,
        ts: st.mtime.toISOString(),
        tsMs: st.mtimeMs,
        date: /^\d{4}-\d{2}-\d{2}$/.test(dateFolder) ? dateFolder : st.mtime.toISOString().slice(0, 10),
        agent: fAgent,
        role: '',
        kind: fKind,
        ...(fDevice ? { device: fDevice } : {}),
        conv: safeText(sessionFull.slice(0, 8), 40),
        sessionId: safeText(sessionFull, 80),
        project: fProject,
        title: fTitle,
        preview: fPreview,
      });
    } catch {
      // skip unreadable inbox file
    }
  }

  all.sort((a, b) => b.tsMs - a.tsMs || a.id.localeCompare(b.id));
  return {
    files: files.length,
    totalEntries: all.length,
    items: limit > 0 ? all.slice(0, limit) : all,
  };
}

function invalidId(msg) {
  return Object.assign(new Error(msg), { code: 'INVALID_ID' });
}

export function listSuperseded(memoryDir) {
  const dir = path.join(memoryDir || '', 'archive', 'superseded');
  if (!memoryDir || !fs.existsSync(dir)) return [];
  const items = [];
  for (const file of listTopMd(dir)) {
    try {
      const st = fs.statSync(file);
      const raw = fs.readFileSync(file, 'utf8');
      const { data, body } = parseFrontmatter(raw);
      const id = `archive/superseded/${path.basename(file)}`;
      items.push({
        id,
        type: String(data.type || 'project'),
        status: 'superseded',
        title: safeText(data.title || path.basename(file, '.md'), 120),
        description: safeText(data.description || '', 160),
        updatedAt: data.updatedAt || st.mtime.toISOString(),
        updatedAtMs: st.mtimeMs,
        validFrom: String(data.validFrom || ''),
        asOf: String(data.asOf || ''),
        supersededBy: String(data.supersededBy || ''),
        preview: bodyPreviewText(body, 160),
        sizeBytes: st.size,
      });
    } catch {
      // skip unreadable
    }
  }
  return items.sort((a, b) => b.updatedAtMs - a.updatedAtMs);
}

export function readMemoryItem(memoryDir, id, { maxBytes = 16384 } = {}) {
  if (typeof id !== 'string' || !id.trim() || id.length > 260) throw invalidId('invalid memory id');
  if (id.includes('\0') || id.includes('\\')) throw invalidId('invalid memory id');

  let rel = id.trim();
  let entryIdx = null;
  const hashPos = rel.lastIndexOf('#');
  if (hashPos !== -1) {
    const rawIdx = rel.slice(hashPos + 1);
    if (!/^\d+$/.test(rawIdx)) throw invalidId('invalid entry index');
    entryIdx = Number(rawIdx);
    rel = rel.slice(0, hashPos);
  }

  const isRootIndex = rel === 'MEMORY.md' && entryIdx == null;
  const isSuperseded = rel.startsWith('archive/superseded/') && rel.endsWith('.md') && entryIdx == null;
  const isEpisode = rel.startsWith('episodes/') && rel.endsWith('.jsonl');
  const parts = rel.split('/');
  if (!isRootIndex && !isSuperseded && !isEpisode && (parts.length < 2 || !ALLOWED_ROOTS.has(parts[0]) || !rel.endsWith('.md'))) {
    throw invalidId('invalid memory scope');
  }
  if (parts.some((seg) => !seg || seg === '.' || seg === '..')) throw invalidId('path traversal rejected');

  let realRoot;
  try {
    realRoot = fs.realpathSync(memoryDir);
  } catch {
    return null;
  }
  const rootPrefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  const candidate = path.resolve(realRoot, rel);
  if (!candidate.startsWith(rootPrefix)) throw invalidId('path escapes memory root');
  if (!fs.existsSync(candidate)) return null;

  const realTarget = fs.realpathSync(candidate);
  if (!realTarget.startsWith(rootPrefix)) throw invalidId('symlink escapes memory root');
  if (!fs.statSync(realTarget).isFile()) return null;

  const norm = fs.readFileSync(realTarget, 'utf8').replace(/\r\n/g, '\n');
  if (isEpisode) {
    const lines = norm.split('\n').filter((l) => l.trim());
    const idx = entryIdx != null ? entryIdx : Math.max(0, lines.length - 1);
    if (idx < 0 || idx >= lines.length) return null;
    try {
      const ep = JSON.parse(lines[idx]);
      const clean = redact(JSON.stringify(ep, null, 2));
      return { id: `${rel}#${idx}`, kind: 'episode', meta: ep, body: clean.slice(0, maxBytes), truncated: clean.length > maxBytes };
    } catch {
      return null;
    }
  }
  const kind = isRootIndex ? 'index' : isSuperseded ? 'superseded' : parts[0] === 'inbox' ? 'inbox' : 'curated';

  if (entryIdx != null) {
    const entries = splitFormatA(norm, rel, 0);
    if (!entries || entryIdx >= entries.length) return null;
    const entry = entries[entryIdx];
    const clean = redact(entry.rawBlock).trim();
    const truncated = clean.length > maxBytes;
    const body = truncated ? clean.slice(0, maxBytes) : clean;
    const { rawBlock: _drop, ...meta } = entry;
    return { id: entry.id, kind: 'inbox', meta, body, truncated };
  }

  const { data, body: rawBody } = parseFrontmatter(norm);
  const clean = redact(rawBody).trim();
  const truncated = clean.length > maxBytes;
  const body = truncated ? clean.slice(0, maxBytes) : clean;
  return { id: rel, kind, meta: { ...data, id: rel }, body, truncated };
}

function tokenize(text) {
  const lower = String(text || '').toLowerCase();
  const tokens = new Set();
  for (const w of lower.match(/[a-z0-9_-]{2,}/g) || []) tokens.add(w);
  for (const run of lower.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    tokens.add(run);
    for (let i = 0; i <= run.length - 2; i += 1) tokens.add(run.slice(i, i + 2));
  }
  return [...tokens];
}

export function matchRelevantCurated(curatedItems = [], { title = '', focus = '', workspace = '', readFiles = [] } = {}) {
  const readSet = new Set(Array.isArray(readFiles) ? readFiles : [...(readFiles || [])]);
  const baseName = workspace ? path.basename(String(workspace).replace(/[\\/]+$/, '')) : '';
  const queryTokens = tokenize([title, focus, baseName].join(' '));
  const scored = [];

  for (const item of curatedItems) {
    const referenced = readSet.has(item.id);
    const hay = `${item.title} ${item.description} ${item.id}`.toLowerCase();
    let score = referenced ? 100 : 0;
    for (const tok of queryTokens) {
      if (hay.includes(tok)) score += tok.length >= 4 ? 3 : 1;
    }
    if (score > 0) scored.push({ ...item, referenced, score });
  }

  return scored.sort((a, b) => b.score - a.score || b.updatedAtMs - a.updatedAtMs).slice(0, 5);
}

export function buildSessionMemorySummary(state, curatedItems = [], inboxItems = []) {
  const sid = state?.session?.id || '';
  const shortSid = sid && sid !== 'default' && sid !== 'none' ? sid.slice(0, 8).toLowerCase() : '';
  const capturedEntries = shortSid
    ? inboxItems.filter((it) => {
        const c = String(it.conv || '').toLowerCase();
        const full = String(it.sessionId || '').toLowerCase();
        return (c && c === shortSid) || (full && full === sid.toLowerCase());
      })
    : [];

  const readFiles = [...(state?.memoryActivity?.readFiles || [])];
  const curatedById = new Map(curatedItems.map((c) => [c.id, c]));
  const readItems = readFiles.map((rel) => {
    const cur = curatedById.get(rel);
    if (cur) return { ...cur };
    if (rel === 'MEMORY.md') {
      return { id: 'MEMORY.md', type: 'index', title: 'MEMORY.md', description: 'Shared memory index', preview: '' };
    }
    return {
      id: rel,
      type: rel.split('/')[0] || 'memory',
      title: path.posix.basename(rel),
      description: rel,
      preview: '',
    };
  });

  const userProfileBaseline = {
    userItems: curatedItems
      .filter((c) => c.type === 'user')
      .slice(0, 12)
      .map(({ id, type, title, description }) => ({ id, type, title, description })),
    feedbackItems: curatedItems
      .filter((c) => c.type === 'feedback')
      .slice(0, 12)
      .map(({ id, type, title, description }) => ({ id, type, title, description })),
  };

  const matchedCurated = matchRelevantCurated(curatedItems, {
    title: state?.session?.title || '',
    focus: state?.plan?.focus || '',
    workspace: state?.session?.workspace || '',
    readFiles,
  });

  const planItems = state?.plan?.items || [];
  const completedItems = planItems.filter((i) => i.status === 'done' || i.status === 'skipped');

  return {
    sessionId: sid,
    title: state?.session?.title || '',
    injected: Boolean(state?.memoryActivity?.injected),
    userTurns: state?.summary?.userTurns || 0,
    lastAsk: state?.summary?.lastAsk || state?.session?.title || '',
    recentAsks: state?.summary?.asks || [],
    lastOutcome: state?.summary?.lastOutcome || '',
    focus: state?.plan?.focus || '',
    completedSteps: completedItems.length,
    totalSteps: planItems.length,
    completedTitles: completedItems.slice(-5).map((i) => i.title),
    skillsUsed: [...(state?.skills?.values?.() || [])].sort((a, b) => b.uses - a.uses).slice(0, 8).map((s) => s.skill),
    referencedFiles: readFiles,
    readItems,
    userProfileBaseline,
    memoryCommands: state?.memoryActivity?.commands || [],
    matchedCurated,
    capturedEntries: capturedEntries.slice(0, 30),
  };
}
