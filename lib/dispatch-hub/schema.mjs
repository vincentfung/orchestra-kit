// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Event schema and small text helpers shared by every dispatch-hub module.

export const SCHEMA_VERSION = 1;

export const KINDS = new Set([
  'session.start',
  'session.phase',
  'plan.update',
  'plan.focus',
  'tool.start',
  'tool.end',
  'bot.start',
  'bot.link',
  'bot.end',
  'skill.assign',
  'usage',
  'context.event',
  'quota.update',
  'board.snapshot',
  'memory.activity',
  'session.summary',
  'note',
]);

export const PLAN_STATUSES = new Set(['pending', 'running', 'done', 'failed', 'skipped']);
export const BOARD_STATUSES = new Set(['todo', 'doing', 'review', 'done', 'blocked']);
export const SUBTASK_STATUSES = new Set(['todo', 'doing', 'done', 'failed', 'skipped']);
export const MEMORY_ACTIONS = new Set(['inject', 'read', 'cmd']);
export const CONTEXT_ACTIONS = new Set(['inject', 'compact', 'prune']);
export const EXEC_MODES = new Set(['plan', 'exec', 'review']);

const SECRET_PATTERNS = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{20,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b(?:Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\b(?:api[_-]?key|token|secret|password|passwd)\s*[=:]\s*\S+/gi,
];

export function redact(text) {
  let out = String(text ?? '');
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[redacted]');
  return out;
}

export function clip(text, max = 160) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim();
  if (flat.length <= max) return flat;
  return `${flat.slice(0, Math.max(0, max - 1))}\u2026`;
}

export function safeText(text, max = 160) {
  return clip(redact(text), max);
}

export function sanitizeId(value, fallback = '') {
  const s = String(value ?? '');
  return /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(s) ? s : fallback;
}

/** Transcript tool arguments arrive JSON-encoded as strings; undo that. */
export function unwrapArg(value) {
  if (typeof value !== 'string') return value;
  const t = value.trim();
  if (t.length > 1 && ((t[0] === '"' && t.at(-1) === '"') || t[0] === '[' || t[0] === '{')) {
    try {
      return JSON.parse(t);
    } catch {
      return value;
    }
  }
  return value;
}

export function unwrapArgs(args) {
  const out = {};
  if (args && typeof args === 'object') {
    for (const [k, v] of Object.entries(args)) out[k] = unwrapArg(v);
  }
  return out;
}

function tailPath(p) {
  const parts = String(p).split(/[\\/]+/).filter(Boolean);
  return parts.slice(-2).join('/');
}

function firstString(a, keys) {
  for (const k of keys) {
    const v = a[k];
    if (typeof v === 'string' && v.trim()) return v;
  }
  return '';
}

/** One short, redacted line describing what a tool call is about. */
export function summarizeToolCall(name, args) {
  const a = unwrapArgs(args);
  const n = String(name || '').toLowerCase();
  let text = '';
  if (/^(read_file|write_file|edit_file)$/.test(n)) {
    const p = firstString(a, ['Path', 'path', 'TargetFile', 'file']);
    text = p ? tailPath(p) : '';
  } else if (n === 'run_command') {
    text = firstString(a, ['toolSummary', 'CommandLine']);
  } else if (n === 'search_web') {
    text = firstString(a, ['query']);
  } else if (n === 'invoke_subagent') {
    text = firstString(a, ['Role', 'TypeName']);
  } else if (n === 'update_steps' || n === 'update_focus') {
    text = '';
  } else {
    text = firstString(a, ['toolSummary', 'Path', 'CommandLine', 'query', 'Prompt', 'Role', 'name', 'action']);
    if (!text) {
      for (const v of Object.values(a)) {
        if (typeof v === 'string' && v.trim()) {
          text = v;
          break;
        }
      }
    }
  }
  return safeText(text, 120);
}

function isoOrNow(ts) {
  const t = typeof ts === 'number' ? ts : Date.parse(ts);
  return Number.isFinite(t) ? new Date(t).toISOString() : new Date().toISOString();
}

function normStatus(value, allowed, fallback) {
  const s = String(value ?? '').toLowerCase();
  return allowed.has(s) ? s : fallback;
}

/** Validate and sanitize an untrusted event. Returns null when unusable. */
export function normalizeEvent(raw) {
  if (!raw || typeof raw !== 'object' || !KINDS.has(raw.kind)) return null;
  const ev = {
    v: SCHEMA_VERSION,
    ts: isoOrNow(raw.ts),
    session: sanitizeId(raw.session, 'default'),
    host: safeText(raw.host || '', 40),
    kind: raw.kind,
  };
  switch (raw.kind) {
    case 'session.start':
      ev.title = safeText(raw.title, 140);
      ev.model = safeText(raw.model, 80);
      ev.workspace = safeText(raw.workspace, 200);
      ev.contextWindow = Number.isFinite(Number(raw.contextWindow)) && Number(raw.contextWindow) > 0
        ? Math.round(Number(raw.contextWindow))
        : null;
      break;
    case 'session.phase':
      ev.phase = raw.phase === 'running' ? 'running' : 'idle';
      break;
    case 'plan.update': {
      const items = Array.isArray(raw.items) ? raw.items.slice(0, 60) : [];
      ev.items = items
        .map((it) => ({
          title: safeText(it?.title, 140),
          status: normStatus(it?.status, PLAN_STATUSES, 'pending'),
        }))
        .filter((it) => it.title);
      break;
    }
    case 'plan.focus':
      ev.text = safeText(raw.text, 160);
      break;
    case 'tool.start':
      ev.id = sanitizeId(raw.id, '');
      ev.name = safeText(raw.name, 60);
      ev.summary = safeText(raw.summary, 120);
      ev.bot = safeText(raw.bot, 60);
      ev.quiet = raw.quiet === true;
      if (!ev.id || !ev.name) return null;
      break;
    case 'tool.end':
      ev.id = sanitizeId(raw.id, '');
      ev.ok = raw.ok !== false;
      ev.ms = Number.isFinite(raw.ms) ? Math.max(0, Math.round(raw.ms)) : null;
      if (raw.error) ev.error = safeText(raw.error, 400);
      if (raw.summary) ev.summary = safeText(raw.summary, 200);
      if (!ev.id) return null;
      break;
    case 'bot.start':
      ev.id = sanitizeId(raw.id, '');
      ev.parentBotId = sanitizeId(raw.parentBotId, '');
      ev.role = safeText(raw.role, 60);
      ev.type = safeText(raw.type, 40);
      ev.tier = safeText(raw.tier, 20);
      ev.task = safeText(raw.task, 140);
      ev.external = raw.external === true;
      ev.childSession = sanitizeId(raw.childSession, '');
      ev.model = safeText(raw.model, 80);
      if (!ev.id) return null;
      break;
    case 'bot.link':
      ev.id = sanitizeId(raw.id, '');
      ev.parentBotId = sanitizeId(raw.parentBotId, '');
      ev.childSession = sanitizeId(raw.childSession, '');
      ev.role = safeText(raw.role, 60);
      ev.type = safeText(raw.type, 40);
      ev.task = safeText(raw.task, 140);
      ev.tier = safeText(raw.tier, 20);
      ev.model = safeText(raw.model, 80);
      if (!ev.id || !ev.childSession) return null;
      break;
    case 'bot.end':
      ev.id = sanitizeId(raw.id, '');
      ev.ok = raw.ok !== false;
      ev.note = safeText(raw.note, 140);
      if (!ev.id) return null;
      break;
    case 'skill.assign':
      ev.skill = safeText(raw.skill, 80);
      ev.subtask = safeText(raw.subtask, 100);
      if (!ev.skill) return null;
      break;
    case 'usage':
      ev.model = safeText(raw.model, 80);
      ev.input = Math.max(0, Number(raw.input) || 0);
      ev.cacheRead = Math.max(0, Number(raw.cacheRead) || 0);
      ev.output = Math.max(0, Number(raw.output) || 0);
      ev.durationMs = Number.isFinite(Number(raw.durationMs)) && Number(raw.durationMs) >= 0
        ? Math.round(Number(raw.durationMs))
        : null;
      const mode = String(raw.execMode || '').toLowerCase();
      ev.execMode = EXEC_MODES.has(mode) ? mode : '';
      break;
    case 'context.event': {
      const action = String(raw.action || '').toLowerCase();
      if (!CONTEXT_ACTIONS.has(action)) return null;
      ev.action = action;
      ev.source = safeText(raw.source || '', 60);
      break;
    }
    case 'quota.update': {
      const rawWindows = Array.isArray(raw.windows) ? raw.windows.slice(0, 6) : [];
      const windows = [];
      for (const w of rawWindows) {
        if (!w || typeof w !== 'object') continue;
        const usedRaw = Number(w.usedPct);
        const remRaw = Number(w.remainingPct);
        let usedPct;
        let remainingPct;
        if (Number.isFinite(usedRaw)) {
          usedPct = Number(Math.min(100, Math.max(0, usedRaw)).toFixed(1));
          remainingPct = Number.isFinite(remRaw)
            ? Number(Math.min(100, Math.max(0, remRaw)).toFixed(1))
            : Number((100 - usedPct).toFixed(1));
        } else if (Number.isFinite(remRaw)) {
          remainingPct = Number(Math.min(100, Math.max(0, remRaw)).toFixed(1));
          usedPct = Number((100 - remainingPct).toFixed(1));
        } else {
          continue;
        }
        const winMinRaw = Number(w.windowMinutes);
        const windowMinutes = Number.isFinite(winMinRaw) && winMinRaw > 0 ? Math.round(winMinRaw) : null;
        let resetsAt = null;
        if (w.resetsAt != null && w.resetsAt !== '') {
          if (typeof w.resetsAt === 'number' && Number.isFinite(w.resetsAt)) {
            const msVal = w.resetsAt < 1e12 ? w.resetsAt * 1000 : w.resetsAt;
            if (Math.abs(msVal) <= 8.64e15) {
              const d = new Date(msVal);
              if (Number.isFinite(d.getTime())) resetsAt = d.toISOString();
            }
          } else {
            const parsed = Date.parse(String(w.resetsAt));
            if (Number.isFinite(parsed) && Math.abs(parsed) <= 8.64e15) resetsAt = new Date(parsed).toISOString();
          }
        }
        windows.push({
          id: safeText(w.id || '', 24),
          label: safeText(w.label || '', 32),
          usedPct,
          remainingPct,
          windowMinutes,
          resetsAt,
        });
      }
      if (!windows.length) return null;
      ev.provider = safeText(raw.provider || '', 40);
      ev.windows = windows;
      break;
    }
    case 'board.snapshot': {
      ev.goal = safeText(raw.goal, 160);
      const tasks = Array.isArray(raw.tasks) ? raw.tasks.slice(0, 80) : [];
      ev.tasks = tasks
        .map((t) => ({
          id: safeText(t?.id, 20),
          title: safeText(t?.title, 120),
          status: normStatus(t?.status, BOARD_STATUSES, 'todo'),
          role: safeText(t?.role, 30),
          tier: safeText(t?.tier, 20),
          owner: safeText(t?.owner, 40),
          deps: Array.isArray(t?.deps)
            ? t.deps.slice(0, 12).map((d) => sanitizeId(d, '')).filter(Boolean)
            : [],
          notes: Array.isArray(t?.notes)
            ? t.notes.slice(-8).map((n) => safeText(n, 140)).filter(Boolean)
            : [],
          doneWhen: safeText(t?.doneWhen, 120),
          subtasks: Array.isArray(t?.subtasks)
            ? t.subtasks.slice(0, 20).map((st, idx) => ({
              id: sanitizeId(st?.id, `S${idx + 1}`),
              title: safeText(st?.title, 120),
              status: normStatus(st?.status, SUBTASK_STATUSES, 'todo'),
            })).filter((st) => st.title)
            : [],
        }))
        .filter((t) => t.id && t.title);
      break;
    }
    case 'memory.activity':
      if (!MEMORY_ACTIONS.has(String(raw.action || '').toLowerCase())) return null;
      ev.action = String(raw.action).toLowerCase();
      ev.target = safeText(raw.target, 160);
      ev.detail = safeText(raw.detail, 160);
      break;
    case 'session.summary':
      ev.lastAsk = safeText(raw.lastAsk, 160);
      ev.lastOutcome = safeText(raw.lastOutcome, 260);
      if (!ev.lastAsk && !ev.lastOutcome) return null;
      break;
    case 'note':
      ev.text = safeText(raw.text, 200);
      break;
    default:
      return null;
  }
  return ev;
}
