#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// team-memory.mjs - universal cross-agent & cross-team pure-Markdown shared memory
// compatible with ~/.agents/memory ($SHARED_MEMORY_DIR).
//
// Dependency-free (node: builtins only). Run with --help for details.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  DEFAULT_DECISION_CONFIG,
  normalizeDecisionConfig,
} from '../../../lib/dispatch-hub/decision-adapter.mjs';
import {
  buildMemoryIndex,
  searchIndexedMemory,
} from '../../../lib/dispatch-hub/memory-index.mjs';
import {
  DEFAULT_SESSION_WINDOW_CONFIG,
  normalizeSessionWindowConfig,
} from '../../../lib/dispatch-hub/session-window.mjs';
import {
  DEFAULT_THOUGHTS_CONFIG,
  normalizeThoughtsConfig,
} from '../../../lib/dispatch-hub/memory-thoughts.mjs';

// Hard minimum shared by every script in these skills. Recommended: 24.
export const MIN_NODE_MAJOR = 22;
if (Number(process.versions.node.split('.')[0]) < MIN_NODE_MAJOR) {
  console.error(`team-memory.mjs: Node.js >= ${MIN_NODE_MAJOR} is required (found v${process.versions.node}). ` +
    'Use Node.js 22 or newer: a version the project pins or nvm already has (`nvm use <version>`), else install 24 with nvm (`nvm install 24 && nvm use 24`).');
  process.exit(1);
}

export const TYPES = ['user', 'feedback', 'project', 'reference'];
export const INDEX_MAX_LINES = 150;
export const INDEX_MAX_BYTES = 6 * 1024;
export const HOOKS_CONFIG_FILE = 'memory-hooks.json';
export const DEFAULT_AUTO_PROMOTE_CONFIG = {
  enabled: true,
  mode: 'hybrid',
  onStopMilestone: true,
  scheduleHours: 6,
  watermarkFiles: 10,
  watermarkBytes: 51200,
  minNewEntries: 3,
  cooldownMinutes: 15,
  archiveAfterHours: 24,
  patternPromoteSessions: 3,
  provider: 'auto',
};
export const DEFAULT_HOOKS_CONFIG = {
  sessionStart: true,
  stopCapture: true,
  autoInit: true,
  minToolSteps: 2,
  autoPromote: { ...DEFAULT_AUTO_PROMOTE_CONFIG },
  sessionWindow: { ...DEFAULT_SESSION_WINDOW_CONFIG },
  thoughts: { ...DEFAULT_THOUGHTS_CONFIG },
  decisionModel: { ...DEFAULT_DECISION_CONFIG },
};

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SECRET_PATTERNS = [
  /\bsk-[A-Za-z0-9_-]{20,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bAIza[0-9A-Za-z_-]{30,}\b/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}\b/gi,
  /-----BEGIN\s+(?:RSA\s+|EC\s+|OPENSSH\s+)?PRIVATE\s+KEY-----/g,
  /\b(?:password|passwd|api[_-]?key|secret[_-]?key|access[_-]?token)\s*[:=]\s*["']?[A-Za-z0-9._~+/=-]{12,}["']?/gi,
];

export const USAGE = `team-memory.mjs - cross-agent and cross-team shared Markdown memory manager.

Usage:
  team-memory.mjs init             [--dir <path>] [--json]
  team-memory.mjs status           [--dir <path>] [--json]
  team-memory.mjs index            [--dir <path>] [--json]
  team-memory.mjs search           --query "<kw>" [--include-inbox] [--include-archive] [--limit 10] [--dir <path>] [--json]
  team-memory.mjs slice            --task "<desc>" [--project <path>] [--limit 5] [--max-bytes 1800] [--dir <path>] [--json]
  team-memory.mjs save             --type <user|feedback|project|reference> --slug <kebab> --title "<t>" --desc "<d>"
                                   (--body "<text>" | --body-file <file>) [--agent <host>] [--role <bot>] [--scope <s >] [--append] [--dir <path>] [--json]
  team-memory.mjs propose          --agent <name> [--role <bot-role>] [--task <id>] --note "<summary>" [--dir <path>] [--json]
  team-memory.mjs rebuild-index    [--dir <path>] [--json]
  team-memory.mjs consolidate-list [--dir <path>] [--json]
  team-memory.mjs archive-inbox    --file <path> [--dir <path>] [--json]
  team-memory.mjs hooks-config     [--show | --init | --session-start on|off | --stop-capture on|off | --auto-init on|off | --min-steps <n>] [--json]

Storage:
  Shared memory root: $SHARED_MEMORY_DIR or ~/.agents/memory
  Hook settings:      $ORCHESTRA_KIT_HOME/memory-hooks.json or ~/.orchestra-kit/memory-hooks.json

Exit codes: 0 ok; 1 usage error; 2 missing file/dir; 3 secret detected and refused.
`;

export class UsageError extends Error {}

export function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

export function resolveStoreDir(overrideDir = null, env = process.env) {
  if (overrideDir) return path.resolve(overrideDir);
  if (env.SHARED_MEMORY_DIR) return path.resolve(env.SHARED_MEMORY_DIR);
  return path.join(homeDir(env), '.agents', 'memory');
}

export function resolveStateDir(env = process.env) {
  if (env.ORCHESTRA_KIT_HOME) return path.resolve(env.ORCHESTRA_KIT_HOME);
  return path.join(homeDir(env), '.orchestra-kit');
}

export function loadHooksConfig(env = process.env) {
  const file = path.join(resolveStateDir(env), HOOKS_CONFIG_FILE);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    return {
      file,
      exists: true,
      config: {
        sessionStart: raw.sessionStart !== undefined ? Boolean(raw.sessionStart) : DEFAULT_HOOKS_CONFIG.sessionStart,
        stopCapture: raw.stopCapture !== undefined ? Boolean(raw.stopCapture) : DEFAULT_HOOKS_CONFIG.stopCapture,
        autoInit: raw.autoInit !== undefined ? Boolean(raw.autoInit) : DEFAULT_HOOKS_CONFIG.autoInit,
        minToolSteps: Number.isInteger(raw.minToolSteps) && raw.minToolSteps >= 0 ? raw.minToolSteps : DEFAULT_HOOKS_CONFIG.minToolSteps,
        autoPromote: mergeAutoPromoteConfig(raw.autoPromote),
        sessionWindow: normalizeSessionWindowConfig(raw.sessionWindow),
        thoughts: normalizeThoughtsConfig(raw.thoughts),
        decisionModel: normalizeDecisionConfig(raw.decisionModel),
      },
    };
  } catch {
    return {
      file,
      exists: false,
      config: {
        ...DEFAULT_HOOKS_CONFIG,
        autoPromote: { ...DEFAULT_AUTO_PROMOTE_CONFIG },
        sessionWindow: { ...DEFAULT_SESSION_WINDOW_CONFIG },
        thoughts: { ...DEFAULT_THOUGHTS_CONFIG },
        decisionModel: { ...DEFAULT_DECISION_CONFIG },
      },
    };
  }
}

function mergeAutoPromoteConfig(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const d = DEFAULT_AUTO_PROMOTE_CONFIG;
  const num = (v, fb, min = 0) => (Number.isFinite(Number(v)) && Number(v) >= min ? Number(v) : fb);
  const mode = ['hybrid', 'auto-strict', 'review-only', 'off'].includes(String(r.mode || '').toLowerCase())
    ? String(r.mode).toLowerCase()
    : d.mode;
  return {
    enabled: r.enabled !== undefined ? Boolean(r.enabled) : d.enabled,
    mode,
    onStopMilestone: r.onStopMilestone !== undefined ? Boolean(r.onStopMilestone) : d.onStopMilestone,
    scheduleHours: num(r.scheduleHours, d.scheduleHours, 1),
    watermarkFiles: num(r.watermarkFiles, d.watermarkFiles, 1),
    watermarkBytes: num(r.watermarkBytes, d.watermarkBytes, 1024),
    minNewEntries: num(r.minNewEntries, d.minNewEntries, 1),
    cooldownMinutes: num(r.cooldownMinutes, d.cooldownMinutes, 0),
    archiveAfterHours: num(r.archiveAfterHours, d.archiveAfterHours, 1),
    patternPromoteSessions: num(r.patternPromoteSessions, d.patternPromoteSessions, 2),
    provider: typeof r.provider === 'string' && r.provider.trim() ? r.provider.trim() : d.provider,
  };
}

export function saveHooksConfig(nextConfig, env = process.env) {
  const file = path.join(resolveStateDir(env), HOOKS_CONFIG_FILE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(nextConfig, null, 2)}\n`, 'utf8');
  return file;
}

export function containsSecret(text) {
  const s = String(text || '');
  return SECRET_PATTERNS.some((re) => {
    re.lastIndex = 0;
    return re.test(s);
  });
}

export function redactSecrets(text) {
  let out = String(text || '');
  for (const re of SECRET_PATTERNS) {
    re.lastIndex = 0;
    out = out.replace(re, '[REDACTED_SECRET]');
  }
  return out;
}

export function parseFrontmatter(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n');
  const m = text.match(/^\s*---\n([\s\S]*?)\n---\n?/);
  if (!m) return { data: {}, body: text };
  const data = {};
  let activeArrayKey = '';
  for (const line of m[1].split('\n')) {
    const itemMatch = /^\s+-\s+(.*)$/.exec(line);
    if (itemMatch && activeArrayKey) {
      let item = itemMatch[1].trim();
      if ((item.startsWith('"') && item.endsWith('"')) || (item.startsWith("'") && item.endsWith("'"))) {
        item = item.slice(1, -1);
      }
      if (!Array.isArray(data[activeArrayKey])) data[activeArrayKey] = [];
      if (item) data[activeArrayKey].push(item);
      continue;
    }
    const kv = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (!kv) {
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
    if (val.startsWith('[') && val.endsWith(']')) {
      try {
        const parsed = JSON.parse(val);
        if (Array.isArray(parsed)) {
          data[key] = parsed.map((x) => String(x).trim()).filter(Boolean);
          continue;
        }
      } catch {
        data[key] = val.slice(1, -1).split(',').map((s) => s.trim().replace(/^["']|["']$/g, '')).filter(Boolean);
        continue;
      }
    }
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    data[key] = val;
  }
  return { data, body: text.slice(m[0].length) };
}

function formatFrontmatter(fields) {
  const lines = ['---'];
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null || v === '') continue;
    if (Array.isArray(v)) {
      const clean = [...new Set(v.map((x) => String(x).replace(/\r?\n/g, ' ').trim()).filter(Boolean))];
      if (!clean.length) continue;
      lines.push(`${k}: ${JSON.stringify(clean)}`);
      continue;
    }
    if (typeof v === 'boolean' || typeof v === 'number') {
      lines.push(`${k}: ${v}`);
      continue;
    }
    const str = String(v).replace(/\r?\n/g, ' ').trim();
    const quoted = /[:#"'{}[\],&*!|>%@`]|^\s|\s$/.test(str) || k === 'updatedAt' || k === 'observedAt' || k === 'validFrom' || k === 'asOf'
      ? JSON.stringify(str)
      : str;
    lines.push(`${k}: ${quoted}`);
  }
  lines.push('---');
  return lines.join('\n');
}

export function initMemoryStore(storeDir) {
  const created = [];
  for (const sub of [...TYPES, 'episodes', 'inbox', 'archive']) {
    const dir = path.join(storeDir, sub);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
      created.push(sub);
    }
  }
  const indexFile = path.join(storeDir, 'MEMORY.md');
  if (!fs.existsSync(indexFile)) {
    const starter = [
      '# Memory Index',
      '',
      'One entry per line: `- [Title](relative-path) - one-line summary`. Budget <= 150 lines / <= 6 KB.',
      '',
      '## user',
      '',
      '## feedback',
      '',
      '## project',
      '',
      '## reference',
      '',
    ].join('\n');
    fs.writeFileSync(indexFile, starter, 'utf8');
    created.push('MEMORY.md');
  }
  const readmeFile = path.join(storeDir, 'README.md');
  if (!fs.existsSync(readmeFile)) {
    const starterReadme = [
      '# Shared Agent Memory Store',
      '',
      'Plain Markdown cross-agent memory shared across coding agents and team bots.',
      '',
      '- `MEMORY.md`: concise index (<= 150 lines / <= 6 KB). Read before non-trivial tasks.',
      '- `user/`, `feedback/`, `project/`, `reference/`: curated records, one file per topic.',
      '- `inbox/`: untrusted raw session proposals awaiting consolidation.',
      '- `archive/`: consolidated inbox logs and retired records (archived, never deleted).',
      '',
    ].join('\n');
    fs.writeFileSync(readmeFile, starterReadme, 'utf8');
    created.push('README.md');
  }
  return { ok: true, storeDir, created };
}

function listMdFiles(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.endsWith('.md'))
      .map((e) => path.join(dir, e.name))
      .sort();
  } catch {
    return [];
  }
}

function walkFiles(dir, out = []) {
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(p, out);
    else if (e.isFile() && e.name !== '.gitkeep') out.push(p);
  }
  return out;
}

export function getMemoryStatus(storeDir, env = process.env) {
  const curated = {};
  for (const t of TYPES) curated[t] = listMdFiles(path.join(storeDir, t)).length;

  let index = { exists: false, lines: 0, bytes: 0, overBudget: false };
  const indexPath = path.join(storeDir, 'MEMORY.md');
  try {
    const text = fs.readFileSync(indexPath, 'utf8');
    const lines = text.split(/\r?\n/).length;
    const bytes = Buffer.byteLength(text, 'utf8');
    index = { exists: true, lines, bytes, overBudget: lines > INDEX_MAX_LINES || bytes > INDEX_MAX_BYTES };
  } catch {
    // missing
  }

  const inboxFiles = walkFiles(path.join(storeDir, 'inbox')).filter((f) => !path.basename(f).startsWith('_'));
  const days = [...new Set(inboxFiles.map((f) => path.basename(path.dirname(f))))].sort();
  const inbox = {
    files: inboxFiles.length,
    bytes: inboxFiles.reduce((acc, f) => acc + fs.statSync(f).size, 0),
    oldest: days[0] || null,
    newest: days[days.length - 1] || null,
  };
  const archiveFiles = walkFiles(path.join(storeDir, 'archive'));
  const hooks = loadHooksConfig(env);

  return {
    ok: true,
    storeDir,
    exists: fs.existsSync(storeDir),
    curated,
    curatedTotal: Object.values(curated).reduce((a, b) => a + b, 0),
    index,
    inbox,
    archive: { files: archiveFiles.length },
    hooks: { configFile: hooks.file, exists: hooks.exists, ...hooks.config },
  };
}

export function rebuildIndex(storeDir, { stateDir = null, env = process.env } = {}) {
  initMemoryStore(storeDir);
  const lines = [
    '# Memory Index',
    '',
    'One entry per line: `- [Title](relative-path) - one-line summary`. Budget <= 150 lines / <= 6 KB.',
  ];
  const counts = {};
  for (const type of TYPES) {
    lines.push('', `## ${type}`, '');
    const files = listMdFiles(path.join(storeDir, type));
    counts[type] = files.length;
    for (const file of files) {
      const raw = fs.readFileSync(file, 'utf8');
      const { data } = parseFrontmatter(raw);
      const status = String(data.status || 'active').toLowerCase();
      if (status === 'superseded' || status === 'archived') continue;
      const base = path.basename(file);
      const title = (data.title || base.replace(/\.md$/, '')).replace(/[\[\]\r\n]/g, ' ').trim();
      const desc = (data.description || '').replace(/[\r\n]+/g, ' ').trim();
      const rel = `${type}/${base}`;
      lines.push(desc ? `- [${title}](${rel}) \u2014 ${desc}` : `- [${title}](${rel})`);
    }
  }
  const text = `${lines.join('\n')}\n`;
  const indexPath = path.join(storeDir, 'MEMORY.md');
  fs.writeFileSync(indexPath, text, 'utf8');
  const explicitState = Boolean(stateDir || env?.ORCHESTRA_KIT_HOME);
  let isDefaultStore = false;
  try {
    isDefaultStore = path.resolve(storeDir) === path.resolve(resolveStoreDir(null, env));
  } catch {
    isDefaultStore = false;
  }
  if (explicitState || (!env?.SHARED_MEMORY_DIR && isDefaultStore)) {
    try { buildMemoryIndex(storeDir, { stateDir, env, persist: true }); } catch { /* derived index is optional */ }
  }
  const lineCount = text.split('\n').length;
  const bytes = Buffer.byteLength(text, 'utf8');
  return {
    ok: true,
    indexPath,
    counts,
    lines: lineCount,
    bytes,
    overBudget: lineCount > INDEX_MAX_LINES || bytes > INDEX_MAX_BYTES,
  };
}

function tokenizeQuery(query) {
  const q = String(query || '').toLowerCase();
  const terms = new Set(q.match(/[a-z0-9][a-z0-9._-]{1,}/g) || []);
  for (const run of q.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    terms.add(run);
    for (let i = 0; i < run.length - 1; i++) terms.add(run.slice(i, i + 2));
  }
  return [...terms];
}

export function searchMemory(storeDir, {
  query,
  includeInbox = false,
  includeArchive = false,
  includeSuperseded = false,
  limit = 10,
  stateDir = null,
  env = process.env,
} = {}) {
  // Prefer derived Okapi BM25 + Entity Alias + Recency/Confidence index for curated/superseded queries.
  if (!includeInbox && !includeArchive && storeDir && fs.existsSync(storeDir)) {
    try {
      const indexed = searchIndexedMemory(storeDir, {
        query,
        stateDir,
        env,
        includeSuperseded: Boolean(includeSuperseded),
        limit,
      });
      if (indexed && Array.isArray(indexed.items)) return indexed.items;
    } catch {
      // fall through to legacy scan
    }
  }
  const terms = tokenizeQuery(query);
  const roots = TYPES.map((t) => ({ scope: t, dir: path.join(storeDir, t) }));
  if (includeInbox) roots.push({ scope: 'inbox', dir: path.join(storeDir, 'inbox') });
  if (includeArchive) roots.push({ scope: 'archive', dir: path.join(storeDir, 'archive') });
  else if (includeSuperseded) roots.push({ scope: 'superseded', dir: path.join(storeDir, 'archive', 'superseded') });

  const hits = [];
  for (const { scope, dir } of roots) {
    const files = scope === 'inbox' || scope === 'archive' ? walkFiles(dir).filter((f) => f.endsWith('.md')) : listMdFiles(dir);
    for (const file of files) {
      let raw;
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch {
        continue;
      }
      const { data, body } = parseFrontmatter(raw);
      const hay = `${path.basename(file)} ${data.title || ''} ${data.description || ''} ${body}`.toLowerCase();
      let score = 0;
      const matched = [];
      for (const term of terms) {
        if (hay.includes(term)) {
          const titleBoost = `${data.title || ''} ${data.description || ''}`.toLowerCase().includes(term) ? 2 : 1;
          score += titleBoost;
          matched.push(term);
        }
      }
      if (score <= 0) continue;
      const snippet = body.trim().replace(/\s+/g, ' ').slice(0, 220);
      hits.push({
        path: file,
        relPath: path.relative(storeDir, file).split(path.sep).join('/'),
        scope,
        type: data.type || scope,
        title: data.title || path.basename(file, '.md'),
        description: data.description || '',
        updatedAt: data.updatedAt || null,
        sourceAgent: data.sourceAgent || null,
        score,
        matched,
        snippet,
      });
    }
  }
  hits.sort((a, b) => b.score - a.score || String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
  return hits.slice(0, limit);
}

export function sliceMemoryForBrief(storeDir, { task, project = null, limit = 5, maxBytes = 1800 } = {}) {
  const combinedQuery = [task, project ? path.basename(project) : ''].filter(Boolean).join(' ');
  const results = searchMemory(storeDir, { query: combinedQuery, limit: Math.max(limit * 2, 8) });
  // Always surface core user/feedback entries if query hits are sparse
  const selected = results.slice(0, limit);
  const lines = [
    'Historical evidence from shared memory (~/.agents/memory); current user instructions and repository rules always win on conflict:',
  ];
  let totalBytes = Buffer.byteLength(lines[0], 'utf8');
  const included = [];
  for (const item of selected) {
    const entry = `- [${item.type}] **${item.title}** (${item.relPath}): ${item.snippet || item.description}`;
    const entryBytes = Buffer.byteLength(entry, 'utf8') + 1;
    if (totalBytes + entryBytes > maxBytes && included.length > 0) break;
    lines.push(entry);
    totalBytes += entryBytes;
    included.push(item);
  }
  return {
    ok: true,
    count: included.length,
    items: included,
    markdown: included.length ? lines.join('\n') : 'No matching entries in shared memory for this task.',
  };
}

export function saveMemory(storeDir, {
  type,
  slug,
  title,
  description,
  body,
  agent = null,
  role = null,
  scope = null,
  append = false,
  status = null,
  confidence = null,
  authority = null,
  validFrom = null,
  asOf = null,
  observedAt = null,
  entities = null,
  provenance = null,
  aliases = null,
  supersedes = null,
  supersededBy = null,
  revisable = null,
  stateDir = null,
  env = process.env,
} = {}) {
  if (!TYPES.includes(type)) throw new UsageError(`--type must be one of: ${TYPES.join(', ')}`);
  if (!slug || !SLUG_RE.test(slug)) throw new UsageError('--slug must be lowercase kebab-case');
  if (!title || !title.trim()) throw new UsageError('--title is required');
  if (!description || !description.trim()) throw new UsageError('--desc is required');

  const combinedCheck = `${title}\n${description}\n${body}`;
  if (containsSecret(combinedCheck)) {
    const err = new Error('Refusing to store potential secret/token/password in curated shared memory');
    err.code = 'SECRET_REFUSED';
    throw err;
  }

  initMemoryStore(storeDir);
  const fileName = `${type}_${slug}.md`;
  const target = path.join(storeDir, type, fileName);
  let nextBody = String(body || '').trim();
  let prevData = {};
  if (fs.existsSync(target)) {
    const prev = parseFrontmatter(fs.readFileSync(target, 'utf8'));
    prevData = prev.data || {};
    if (append && prev.body.trim()) {
      nextBody = `${prev.body.trim()}\n\n${nextBody}`;
    }
  }
  const nowIso = new Date().toISOString();
  const prevEntities = Array.isArray(prevData.entities) ? prevData.entities : [];
  const prevProv = Array.isArray(prevData.provenance) ? prevData.provenance : [];
  const prevAliases = Array.isArray(prevData.aliases) ? prevData.aliases : [];
  const mergedEntities = Array.isArray(entities) ? [...new Set([...prevEntities, ...entities])] : (prevEntities.length ? prevEntities : undefined);
  const mergedProv = Array.isArray(provenance) ? [...new Set([...prevProv, ...provenance])] : (prevProv.length ? prevProv : undefined);
  const mergedAliases = Array.isArray(aliases) ? [...new Set([...prevAliases, ...aliases])] : (prevAliases.length ? prevAliases : undefined);
  const confVal = Number.isFinite(Number(confidence)) && confidence !== null
    ? Math.max(0, Math.min(1, Number(confidence)))
    : (Number.isFinite(Number(prevData.confidence)) ? Number(prevData.confidence) : 0.9);

  const fm = formatFrontmatter({
    type,
    title: title.trim(),
    description: description.trim(),
    updatedAt: nowIso,
    sourceAgent: agent || prevData.sourceAgent || undefined,
    teamRole: role || prevData.teamRole || undefined,
    scope: scope || prevData.scope || undefined,
    status: status || prevData.status || 'active',
    confidence: Number(confVal.toFixed(2)),
    authority: authority || prevData.authority || (agent === 'auto-promote' ? 'inferred-episode' : 'curated-manual'),
    validFrom: validFrom || prevData.validFrom || nowIso.slice(0, 10),
    asOf: asOf || nowIso,
    observedAt: observedAt || prevData.observedAt || nowIso,
    entities: mergedEntities,
    provenance: mergedProv,
    aliases: mergedAliases,
    supersedes: supersedes || prevData.supersedes || undefined,
    supersededBy: supersededBy || prevData.supersededBy || undefined,
    revisable: revisable !== null ? Boolean(revisable) : (prevData.revisable !== undefined ? prevData.revisable : true),
  });
  fs.writeFileSync(target, `${fm}\n\n${nextBody}\n`, 'utf8');
  const idx = rebuildIndex(storeDir, { stateDir, env });
  return {
    ok: true,
    file: target,
    relPath: `${type}/${fileName}`,
    index: { lines: idx.lines, bytes: idx.bytes, overBudget: idx.overBudget },
  };
}

export function proposeMemory(storeDir, { agent = 'antigravity', role = null, task = null, note, deviceId = null, sessionId = null, env = process.env } = {}) {
  if (!note || !String(note).trim()) throw new UsageError('--note is required');
  initMemoryStore(storeDir);
  const now = new Date();
  const day = now.toISOString().slice(0, 10);
  const safeAgent = String(agent || 'agent').toLowerCase().replace(/[^a-z0-9_-]/g, '-');
  let resolvedDevice = deviceId ? String(deviceId).toLowerCase().replace(/[^a-z0-9-]/g, '') : '';
  if (!resolvedDevice && env) {
    try {
      const cfg = JSON.parse(fs.readFileSync(path.join(resolveStateDir(env), 'memory-sync.json'), 'utf8'));
      if (cfg?.deviceId && /^[a-z0-9][a-z0-9-]{2,23}$/.test(String(cfg.deviceId))) {
        resolvedDevice = String(cfg.deviceId);
      }
    } catch {
      // unconfigured: keep legacy filename
    }
  }
  const cleanSession = sessionId && !['default', 'none'].includes(String(sessionId).toLowerCase())
    ? String(sessionId).trim().replace(/[^A-Za-z0-9._-]/g, '').slice(0, 80)
    : '';
  const inboxDayDir = path.join(storeDir, 'inbox', day);
  fs.mkdirSync(inboxDayDir, { recursive: true });
  const fileName = resolvedDevice ? `${safeAgent}-${resolvedDevice}-notes.md` : `${safeAgent}-notes.md`;
  const target = path.join(inboxDayDir, fileName);
  const cleanLines = redactSecrets(String(note).trim())
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .slice(0, 8);
  const metaParts = [`time=${now.toISOString()}`, `agent=${safeAgent}`];
  if (role) metaParts.push(`role=${String(role).trim()}`);
  if (task) metaParts.push(`task=${String(task).trim()}`);
  if (resolvedDevice) metaParts.push(`device=${resolvedDevice}`);
  if (cleanSession) metaParts.push(`session=${cleanSession}`);
  const block = [`## ${metaParts.join(' | ')}`, ...cleanLines, ''].join('\n');
  fs.appendFileSync(target, `${fs.existsSync(target) ? '\n' : ''}${block}`, 'utf8');
  return {
    ok: true,
    file: target,
    day,
    agent: safeAgent,
    ...(resolvedDevice ? { deviceId: resolvedDevice } : {}),
    ...(cleanSession ? { session: cleanSession } : {}),
  };
}

export function listInboxForConsolidation(storeDir) {
  const inboxRoot = path.join(storeDir, 'inbox');
  const files = walkFiles(inboxRoot).filter((f) => f.endsWith('.md') && !path.basename(f).startsWith('_')).sort();
  return {
    ok: true,
    storeDir,
    count: files.length,
    files: files.map((f) => {
      const content = fs.readFileSync(f, 'utf8');
      return {
        path: f,
        relPath: path.relative(storeDir, f).split(path.sep).join('/'),
        bytes: Buffer.byteLength(content, 'utf8'),
        preview: content.slice(0, 300),
      };
    }),
  };
}

export function archiveInboxFile(storeDir, fileArg) {
  const abs = path.isAbsolute(fileArg) ? path.resolve(fileArg) : path.resolve(storeDir, fileArg);
  const inboxRoot = path.resolve(storeDir, 'inbox');
  if (!abs.startsWith(inboxRoot + path.sep)) {
    throw new UsageError(`file must reside inside ${inboxRoot}`);
  }
  if (!fs.existsSync(abs)) {
    const err = new Error(`inbox file not found: ${abs}`);
    err.code = 'ENOENT';
    throw err;
  }
  const relInsideInbox = path.relative(inboxRoot, abs);
  const dest = path.join(storeDir, 'archive', 'inbox', relInsideInbox);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  try {
    fs.renameSync(abs, dest);
  } catch {
    fs.copyFileSync(abs, dest);
    fs.unlinkSync(abs);
  }
  return { ok: true, from: abs, to: dest };
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') return { help: true };
  const commands = [
    'init', 'status', 'index', 'search', 'slice', 'save',
    'propose', 'rebuild-index', 'consolidate-list', 'archive-inbox', 'hooks-config',
  ];
  if (!commands.includes(command)) throw new UsageError(`unknown command: ${command}`);
  const opts = {
    command, dir: null, json: false, includeInbox: false, includeArchive: false,
    append: false, limit: 10, maxBytes: 1800,
  };
  const valued = {
    '--dir': 'dir', '--query': 'query', '--limit': 'limit', '--task': 'task', '--project': 'project',
    '--max-bytes': 'maxBytes', '--type': 'type', '--slug': 'slug', '--title': 'title', '--desc': 'desc',
    '--body': 'body', '--body-file': 'bodyFile', '--agent': 'agent', '--role': 'role', '--scope': 'scope',
    '--note': 'note', '--file': 'file', '--session-start': 'sessionStart', '--stop-capture': 'stopCapture',
    '--auto-init': 'autoInit', '--min-steps': 'minSteps',
    '--auto-promote': 'autoPromote', '--auto-promote-mode': 'autoPromoteMode',
    '--schedule-hours': 'scheduleHours', '--cooldown-minutes': 'cooldownMinutes',
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--include-inbox') { opts.includeInbox = true; continue; }
    if (a === '--include-archive') { opts.includeArchive = true; continue; }
    if (a === '--append') { opts.append = true; continue; }
    if (a === '--show') { opts.show = true; continue; }
    if (a === '--init') { opts.initHooks = true; continue; }
    if (valued[a]) {
      const v = rest[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      opts[valued[a]] = v;
      continue;
    }
    throw new UsageError(`unknown argument: ${a}`);
  }
  opts.limit = Number(opts.limit) || 10;
  opts.maxBytes = Number(opts.maxBytes) || 1800;
  if (command === 'search' && !opts.query) throw new UsageError('search needs --query');
  if (command === 'slice' && !opts.task) throw new UsageError('slice needs --task');
  if (command === 'save' && !opts.body && !opts.bodyFile) throw new UsageError('save needs --body or --body-file');
  if (command === 'propose' && !opts.note) throw new UsageError('propose needs --note');
  if (command === 'archive-inbox' && !opts.file) throw new UsageError('archive-inbox needs --file');
  return opts;
}

export function main(argv = process.argv.slice(2), env = process.env) {
  if (argv[0] === 'sync') {
    const syncScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'memory-sync.mjs');
    const res = spawnSync(process.execPath, [syncScript, ...argv.slice(1)], { env, stdio: 'inherit' });
    return res.status ?? 1;
  }
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`team-memory: ${err.message}\nRun with --help for usage.\n`);
      return 1;
    }
    throw err;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  const storeDir = resolveStoreDir(opts.dir, env);

  try {
    if (opts.command === 'hooks-config') {
      const loaded = loadHooksConfig(env);
      const next = { ...loaded.config, autoPromote: { ...loaded.config.autoPromote } };
      let changed = Boolean(opts.initHooks);
      const parseOnOff = (flag, v) => {
        if (!['on', 'off', 'true', 'false'].includes(String(v).toLowerCase())) {
          throw new UsageError(`${flag} must be on or off`);
        }
        return ['on', 'true'].includes(String(v).toLowerCase());
      };
      if (opts.sessionStart !== undefined) { next.sessionStart = parseOnOff('--session-start', opts.sessionStart); changed = true; }
      if (opts.stopCapture !== undefined) { next.stopCapture = parseOnOff('--stop-capture', opts.stopCapture); changed = true; }
      if (opts.autoInit !== undefined) { next.autoInit = parseOnOff('--auto-init', opts.autoInit); changed = true; }
      if (opts.minSteps !== undefined) {
        const n = Number(opts.minSteps);
        if (!Number.isInteger(n) || n < 0) throw new UsageError('--min-steps must be a non-negative integer');
        next.minToolSteps = n;
        changed = true;
      }
      if (opts.autoPromote !== undefined) { next.autoPromote.enabled = parseOnOff('--auto-promote', opts.autoPromote); changed = true; }
      if (opts.autoPromoteMode !== undefined) {
        const m = String(opts.autoPromoteMode).toLowerCase();
        if (!['hybrid', 'auto-strict', 'review-only', 'off'].includes(m)) {
          throw new UsageError('--auto-promote-mode must be hybrid, auto-strict, review-only, or off');
        }
        next.autoPromote.mode = m;
        changed = true;
      }
      if (opts.scheduleHours !== undefined) {
        const h = Number(opts.scheduleHours);
        if (!Number.isFinite(h) || h < 1) throw new UsageError('--schedule-hours must be >= 1');
        next.autoPromote.scheduleHours = h;
        changed = true;
      }
      if (opts.cooldownMinutes !== undefined) {
        const c = Number(opts.cooldownMinutes);
        if (!Number.isFinite(c) || c < 0) throw new UsageError('--cooldown-minutes must be >= 0');
        next.autoPromote.cooldownMinutes = c;
        changed = true;
      }
      if (changed) saveHooksConfig(next, env);
      process.stdout.write(`${JSON.stringify({ ok: true, file: loaded.file, config: next }, null, 2)}\n`);
      return 0;
    }

    if (opts.command === 'init') {
      process.stdout.write(`${JSON.stringify(initMemoryStore(storeDir), null, 2)}\n`);
      return 0;
    }
    if (opts.command === 'status') {
      process.stdout.write(`${JSON.stringify(getMemoryStatus(storeDir, env), null, 2)}\n`);
      return 0;
    }
    if (opts.command === 'index') {
      const indexFile = path.join(storeDir, 'MEMORY.md');
      if (!fs.existsSync(indexFile)) {
        process.stderr.write(`team-memory: MEMORY.md not found in ${storeDir}\n`);
        return 2;
      }
      const content = fs.readFileSync(indexFile, 'utf8');
      if (opts.json) {
        process.stdout.write(`${JSON.stringify({ ok: true, indexFile, bytes: Buffer.byteLength(content, 'utf8'), content }, null, 2)}\n`);
      } else {
        process.stdout.write(content);
      }
      return 0;
    }
    if (opts.command === 'search') {
      const hits = searchMemory(storeDir, {
        query: opts.query,
        includeInbox: opts.includeInbox,
        includeArchive: opts.includeArchive,
        limit: opts.limit,
      });
      process.stdout.write(`${JSON.stringify({ ok: true, count: hits.length, hits }, null, 2)}\n`);
      return 0;
    }
    if (opts.command === 'slice') {
      const res = sliceMemoryForBrief(storeDir, {
        task: opts.task,
        project: opts.project,
        limit: opts.limit,
        maxBytes: opts.maxBytes,
      });
      if (opts.json) process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      else process.stdout.write(`${res.markdown}\n`);
      return 0;
    }
    if (opts.command === 'save') {
      const body = opts.bodyFile ? fs.readFileSync(path.resolve(opts.bodyFile), 'utf8') : opts.body;
      const res = saveMemory(storeDir, {
        type: opts.type,
        slug: opts.slug,
        title: opts.title,
        description: opts.desc,
        body,
        agent: opts.agent,
        role: opts.role,
        scope: opts.scope,
        append: opts.append,
      });
      if (env.ORCHESTRA_KIT_NO_MEMORY_SYNC !== '1' && env.CI !== 'true') {
        try {
          const cfg = JSON.parse(fs.readFileSync(path.join(resolveStateDir(env), 'memory-sync.json'), 'utf8'));
          if (cfg?.mode === 'github' && cfg?.remoteUrl) {
            const syncScript = path.join(path.dirname(fileURLToPath(import.meta.url)), 'memory-sync.mjs');
            const child = spawn(process.execPath, [syncScript, 'push'], { env, detached: true, stdio: 'ignore', windowsHide: true });
            child.unref?.();
          }
        } catch {
          // sync is optional and fail-open
        }
      }
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (opts.command === 'propose') {
      const res = proposeMemory(storeDir, {
        agent: opts.agent || 'antigravity',
        role: opts.role,
        task: opts.task,
        note: opts.note,
        env,
      });
      process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
      return 0;
    }
    if (opts.command === 'rebuild-index') {
      process.stdout.write(`${JSON.stringify(rebuildIndex(storeDir), null, 2)}\n`);
      return 0;
    }
    if (opts.command === 'consolidate-list') {
      process.stdout.write(`${JSON.stringify(listInboxForConsolidation(storeDir), null, 2)}\n`);
      return 0;
    }
    if (opts.command === 'archive-inbox') {
      process.stdout.write(`${JSON.stringify(archiveInboxFile(storeDir, opts.file), null, 2)}\n`);
      return 0;
    }
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`team-memory: ${err.message}\n`);
      return 1;
    }
    if (err.code === 'SECRET_REFUSED') {
      process.stderr.write(`team-memory: ${err.message}\n`);
      return 3;
    }
    if (err.code === 'ENOENT') {
      process.stderr.write(`team-memory: ${err.message}\n`);
      return 2;
    }
    throw err;
  }
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = main();
}
