// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Codex rollout JSONL adapter: discovers Codex CLI session transcripts and
// translates Codex 0.174.0 rollout steps into normalized dispatch events.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeText, sanitizeId, summarizeToolCall, unwrapArg, unwrapArgs } from '../../dispatch-hub/schema.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const focusStateCache = new Map();

function codexHomeFromSessionsDir(sessionsDir) {
  if (!sessionsDir) return '';
  const resolved = path.resolve(sessionsDir);
  return path.basename(resolved).toLowerCase() === 'sessions' ? path.dirname(resolved) : resolved;
}

function sqliteFingerprint(dbPath) {
  const parts = [];
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = fs.statSync(p);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push('-');
    }
  }
  return parts[0] === '-' ? '' : parts.join('|');
}

/**
 * Reads the currently focused Codex Desktop sidebar thread UUID from
 * `<codexHome>/.codex-global-state.sqlite` (`desktop-last-route-v1`).
 * Uses a cheap statSync fingerprint cache (db + wal) and fails open to ''.
 */
export function readCodexFocusedSession(sessionsDir) {
  if (!DatabaseSync || !sessionsDir) return '';
  const codexHome = codexHomeFromSessionsDir(sessionsDir);
  if (!codexHome) return '';
  const dbPath = path.join(codexHome, '.codex-global-state.sqlite');
  const fp = sqliteFingerprint(dbPath);
  if (!fp) return '';
  const cached = focusStateCache.get(dbPath);
  if (cached && cached.fp === fp) return cached.sessionId;

  let db;
  let sessionId = cached?.sessionId || '';
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare("SELECT value FROM settings WHERE key = 'desktop-last-route-v1'").get();
    if (row && typeof row.value === 'string') {
      const parsed = JSON.parse(row.value);
      const route = typeof parsed?.route === 'string' ? parsed.route : '';
      const m = UUID_RE.exec(route);
      sessionId = m ? sanitizeId(m[1], '') : '';
    } else {
      sessionId = '';
    }
    focusStateCache.set(dbPath, { fp, sessionId });
  } catch {
    focusStateCache.set(dbPath, { fp, sessionId });
    return sessionId;
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  return sessionId;
}

const UUID_RE = /([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})/;
const MAX_WALK_DEPTH = 4;
const WRITE_TOOL_RE = /^(?:write_file|edit_file|apply_patch)$/i;
const SKILL_PATH_RE = /(?:^|[\\/])([^\\/\s"'`]+)[\\/]SKILL\.md(?=['"`\s,;)]|$)/gi;
const MEMORY_QUOTED_RE = /["'][^"'\r\n]*?\.agents[\\/]memory[\\/]([^"'\r\n]+?\.md)["']/gi;
const MEMORY_PLAIN_RE = /\.agents[\\/]memory[\\/]([^"'`\s\r\n]+?\.md)(?=['"`\s,;)]|$)/gi;
const TEAM_MEMORY_CMD_RE = /\bteam-memory(?:\.mjs)?\s+([a-z][a-z0-9-]*)/i;

export function codexSessionsDir(env = process.env, home = env.HOME || env.USERPROFILE || os.homedir()) {
  if (env.CODEX_SESSIONS_DIR) return path.resolve(env.CODEX_SESSIONS_DIR);
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  return path.join(codexHome, 'sessions');
}

function extractSessionId(filename) {
  const m = UUID_RE.exec(filename);
  if (m) return sanitizeId(m[1], '');
  const base = path.basename(filename, '.jsonl');
  return sanitizeId(base, '');
}

/** Recursively walks up to depth 4 for rollout-*.jsonl; newest mtimeMs first. */
export function listCodexTranscripts(sessionsDir, { limit = 12 } = {}) {
  if (!sessionsDir) return [];
  const found = [];

  function walk(dir, depth) {
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (depth < MAX_WALK_DEPTH) walk(full, depth + 1);
      } else if (entry.isFile() && /^rollout-.*\.jsonl$/i.test(entry.name)) {
        const id = extractSessionId(entry.name);
        if (!id) continue;
        try {
          const st = fs.statSync(full);
          found.push({ id, file: full, mtimeMs: st.mtimeMs, size: st.size });
        } catch {
          // file vanished between readdir and stat
        }
      }
    }
  }

  walk(sessionsDir, 0);
  const cap = Math.max(0, Number(limit) || 0);
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, cap);
}

export function codexTranscriptPath(sessionsDir, sessionId) {
  if (!sessionsDir) return '';
  if (sessionId) {
    const target = String(sessionId).toLowerCase();
    const match = listCodexTranscripts(sessionsDir, { limit: 1000 }).find(
      (item) => item.id.toLowerCase() === target || path.basename(item.file, '.jsonl').toLowerCase() === target,
    );
    if (match) return match.file;
    return path.join(sessionsDir, `rollout-${sessionId}.jsonl`);
  }
  return path.join(sessionsDir, 'rollout.jsonl');
}

export function resolveCodexTranscriptFile(sessionsDir, sessionId) {
  if (!sessionsDir || !sessionId) return '';
  if (DatabaseSync) {
    const codexHome = codexHomeFromSessionsDir(sessionsDir);
    const stateDbPath = codexHome ? path.join(codexHome, 'state_5.sqlite') : '';
    if (stateDbPath && fs.existsSync(stateDbPath)) {
      let db;
      try {
        db = new DatabaseSync(stateDbPath, { readOnly: true });
        const row = db.prepare('SELECT rollout_path FROM threads WHERE id = ?').get(sessionId);
        if (row && typeof row.rollout_path === 'string' && row.rollout_path.trim()) {
          const cleanPath = row.rollout_path.trim().replace(/^\\\\\?\\/, '');
          try {
            if (fs.existsSync(cleanPath) && fs.statSync(cleanPath).isFile()) return cleanPath;
          } catch {}
        }
      } catch {
        // fall through to directory scan
      } finally {
        if (db) {
          try { db.close(); } catch {}
        }
      }
    }
  }
  const target = String(sessionId).toLowerCase();
  const match = listCodexTranscripts(sessionsDir, { limit: 1000 }).find(
    (item) => item.id.toLowerCase() === target || path.basename(item.file, '.jsonl').toLowerCase() === target,
  );
  return match ? match.file : '';
}

function readFirstLine(file, maxBytes = 16 * 1024) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const buf = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buf, 0, maxBytes, 0);
    if (bytesRead <= 0) return '';
    const text = buf.toString('utf8', 0, bytesRead);
    const lines = text.split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (line) return line;
    }
    return '';
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/** Reads the leading session_meta line from a Codex rollout file without loading the full file. */
export function readCodexSessionMeta(file) {
  if (!file) return null;
  const firstLine = readFirstLine(file);
  if (!firstLine) return null;
  let obj;
  try {
    obj = JSON.parse(firstLine);
  } catch {
    return null;
  }
  if (!obj || obj.type !== 'session_meta' || !obj.payload || typeof obj.payload !== 'object') {
    return null;
  }
  const p = obj.payload;
  const spawnMeta = p.source?.subagent?.thread_spawn;
  const parentThreadId = sanitizeId(p.parent_thread_id || spawnMeta?.parent_thread_id || '', '');
  const isSubagent = Boolean(parentThreadId || p.thread_source === 'subagent' || p.source?.subagent);
  const agentNickname = safeText(p.agent_nickname || spawnMeta?.agent_nickname || '', 60);
  const agentRole = safeText(p.agent_role || spawnMeta?.agent_role || '', 40);
  const runtimeWorkspaceRoots = Array.isArray(p.runtime_workspace_roots)
    ? p.runtime_workspace_roots.filter((x) => typeof x === 'string' && x.trim())
    : [];
  return {
    id: sanitizeId(p.id || p.session_id || '', ''),
    sessionId: sanitizeId(p.session_id || p.id || '', ''),
    parentThreadId,
    isSubagent,
    agentNickname,
    agentRole,
    cwd: typeof p.cwd === 'string' ? p.cwd : '',
    runtimeWorkspaceRoots,
    model: typeof p.model === 'string' ? p.model.trim() : '',
    contextWindow: Number.isFinite(p.context_window) && p.context_window > 0 ? Math.round(p.context_window) : null,
  };
}

function normFsPath(p) {
  if (!p || typeof p !== 'string') return '';
  return path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function matchWorkspaceScore(roots, target) {
  if (!target) return 0;
  let best = 0;
  for (const r of roots) {
    if (!r) continue;
    if (r === target) return 2;
    if (r.startsWith(`${target}/`) || target.startsWith(`${r}/`)) best = Math.max(best, 1);
  }
  return best;
}

/**
 * Resolves the most likely active top-level Codex session UUID for MCP/board auto-binding.
 * Subagent rollouts are never returned directly; their workspace roots and mtime propagate
 * onto their parent thread so long-lived parent sessions stay matched.
 */
export function resolveActiveCodexSession({ env = process.env, projectDir = '', nowMs = Date.now() } = {}) {
  const dir = codexSessionsDir(env);
  const items = listCodexTranscripts(dir, { limit: 24 });
  if (!items.length) return '';

  const target = projectDir ? normFsPath(projectDir) : '';
  const parents = new Map();
  const ensureParent = (id, mtimeMs = 0) => {
    let rec = parents.get(id);
    if (!rec) {
      rec = { id, mtimeMs: 0, roots: new Set(), hasTopLevel: false };
      parents.set(id, rec);
    }
    if (mtimeMs > rec.mtimeMs) rec.mtimeMs = mtimeMs;
    return rec;
  };

  for (const item of items) {
    const meta = readCodexSessionMeta(item.file);
    if (meta?.isSubagent && meta.parentThreadId) {
      const pRec = ensureParent(meta.parentThreadId, item.mtimeMs);
      if (meta.cwd) pRec.roots.add(normFsPath(meta.cwd));
      for (const rt of meta.runtimeWorkspaceRoots) pRec.roots.add(normFsPath(rt));
      continue;
    }
    if (meta?.isSubagent) continue;
    const pRec = ensureParent(item.id, item.mtimeMs);
    pRec.hasTopLevel = true;
    if (meta?.cwd) pRec.roots.add(normFsPath(meta.cwd));
    if (meta?.runtimeWorkspaceRoots) {
      for (const rt of meta.runtimeWorkspaceRoots) pRec.roots.add(normFsPath(rt));
    }
  }

  const list = [...parents.values()].map((rec) => ({
    ...rec,
    active: nowMs - rec.mtimeMs <= 60_000,
    wsScore: matchWorkspaceScore(rec.roots, target),
  }));
  if (!list.length) return '';

  const byScoreThenMtime = (a, b) => (b.wsScore - a.wsScore) || (b.mtimeMs - a.mtimeMs);
  const byMtime = (a, b) => b.mtimeMs - a.mtimeMs;

  const activeWs = list.filter((x) => x.active && x.wsScore > 0).sort(byScoreThenMtime);
  if (activeWs.length) return activeWs[0].id;

  const activeAny = list.filter((x) => x.active).sort(byMtime);
  if (activeAny.length) return activeAny[0].id;

  const anyWs = list.filter((x) => x.wsScore > 0).sort(byScoreThenMtime);
  if (anyWs.length) return anyWs[0].id;

  const topLevel = list.filter((x) => x.hasTopLevel).sort(byMtime);
  if (topLevel.length) return topLevel[0].id;

  return list.sort(byMtime)[0].id;
}

function extractMessageText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts = [];
  for (const item of content) {
    if (typeof item === 'string') {
      parts.push(item);
    } else if (item && typeof item === 'object' && typeof item.text === 'string') {
      parts.push(item.text);
    }
  }
  return parts.join('\n');
}

function cleanUserMessage(text) {
  let s = String(text || '');
  const req = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(s);
  if (req) return req[1];
  s = s.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '');
  s = s.replace(/<turn_aborted>[\s\S]*?<\/turn_aborted>/gi, '');
  return s.trim();
}

function parseToolArgs(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
    return unwrapArgs(rawArgs);
  }
  if (typeof rawArgs === 'string') {
    const trimmed = rawArgs.trim();
    if (trimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return unwrapArgs(parsed);
        }
      } catch {
        // plain string tool input such as apply_patch diffs
      }
    }
    const unwrapped = unwrapArg(rawArgs);
    return trimmed ? { input: typeof unwrapped === 'string' ? unwrapped : rawArgs } : {};
  }
  return {};
}

function collectStrings(value, out = []) {
  if (typeof value === 'string') {
    if (value) out.push(value);
  } else if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out);
  } else if (value && typeof value === 'object') {
    for (const v of Object.values(value)) collectStrings(v, out);
  }
  return out;
}

function outputToText(output) {
  if (typeof output === 'string') return output;
  if (Array.isArray(output)) return extractMessageText(output);
  if (output && typeof output === 'object') {
    if (typeof output.output === 'string') return output.output;
    try {
      return JSON.stringify(output);
    } catch {
      return String(output);
    }
  }
  return '';
}

function outputLooksFailed(output) {
  if (output && typeof output === 'object' && !Array.isArray(output)) {
    if (output.isError === true) return true;
    if (Number.isFinite(output.exit_code) && output.exit_code !== 0) return true;
    if (output.metadata && Number.isFinite(output.metadata.exit_code) && output.metadata.exit_code !== 0) return true;
  }
  const head = outputToText(output).slice(0, 4000);
  if (!head) return false;
  return (
    /"isError"\s*:\s*true/i.test(head) ||
    /"exit_code"\s*:\s*[1-9]\d*/i.test(head) ||
    /\b(?:exited with code|exit code)[:\s]+[1-9]\d*/i.test(head) ||
    /\bCommand failed\b/i.test(head) ||
    /^\s*error:/i.test(head)
  );
}

function normalizeTokenCounts(rawInput, cacheRead, output, totalTokens) {
  // OpenAI/Codex reports input_tokens inclusive of cached_input_tokens (total = input + output).
  // Subtract cached_input_tokens unless total_tokens proves they were already non-overlapping.
  let input = rawInput;
  if (cacheRead > 0 && rawInput >= cacheRead) {
    const nonOverlapping = totalTokens > 0 && rawInput + cacheRead + output === totalTokens;
    if (!nonOverlapping) input = Math.max(0, rawInput - cacheRead);
  }
  return { input, cacheRead, output };
}

const SUBAGENT_NOTIF_RE = /<subagent_notification>\s*([\s\S]*?)\s*<\/subagent_notification>/gi;
const WORLD_SUBAGENT_LINE_RE = /^\s*-\s*([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\s*:\s*(.+?)\s*$/;
const GENERIC_ROLES = new Set(['', 'bot', 'subagent', 'worker']);

function parseStatusOutcome(statusVal) {
  if (statusVal && typeof statusVal === 'object' && !Array.isArray(statusVal)) {
    if (Object.prototype.hasOwnProperty.call(statusVal, 'completed')) {
      return { terminal: true, ok: true, note: typeof statusVal.completed === 'string' ? statusVal.completed : 'completed' };
    }
    for (const badKey of ['errored', 'failed', 'aborted', 'cancelled', 'error']) {
      if (Object.prototype.hasOwnProperty.call(statusVal, badKey)) {
        const msg = statusVal[badKey];
        return { terminal: true, ok: false, note: typeof msg === 'string' ? msg : badKey };
      }
    }
    return { terminal: false, ok: true, note: '' };
  }
  if (typeof statusVal === 'string') {
    const s = statusVal.trim().toLowerCase();
    if (s === 'completed' || s === 'done' || s === 'shutdown' || s === 'closed') {
      return { terminal: true, ok: true, note: s };
    }
    if (s === 'errored' || s === 'failed' || s === 'aborted' || s === 'cancelled' || s === 'error') {
      return { terminal: true, ok: false, note: s };
    }
  }
  return { terminal: false, ok: true, note: '' };
}

function collectJsonObjectsFromOutput(output) {
  const texts = [];
  if (typeof output === 'string') texts.push(output);
  else if (Array.isArray(output)) {
    for (const item of output) {
      if (typeof item === 'string') texts.push(item);
      else if (item && typeof item === 'object' && typeof item.text === 'string') texts.push(item.text);
    }
  } else if (output && typeof output === 'object') {
    return [output];
  }
  const objs = [];
  for (const t of texts) {
    const trimmed = t.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
      try {
        const o = JSON.parse(trimmed);
        if (o && typeof o === 'object' && !Array.isArray(o)) {
          objs.push(o);
          continue;
        }
      } catch {
        // fall through to line-by-line parse
      }
    }
    for (const rawLine of trimmed.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line.startsWith('{') || !line.endsWith('}')) continue;
      try {
        const o = JSON.parse(line);
        if (o && typeof o === 'object' && !Array.isArray(o)) objs.push(o);
      } catch {
        // skip non-JSON line
      }
    }
  }
  return objs;
}

export class CodexStepTranslator {
  constructor({ sessionId = 'default', host = 'codex' } = {}) {
    this.sessionId = sessionId;
    this.host = host;
    this.reset();
  }

  reset() {
    this.model = '';
    this.workspace = '';
    this.turnId = '';
    this.parentThreadId = '';
    this.contextWindow = null;
    this.completed = false;
    this.meta = null;
    this.started = false;
    this.titleSet = false;
    this.memoryInjected = false;
    this.callSeq = 0;
    this.pendingCalls = new Map();
    this.pendingOrder = [];
    this.prevTotalUsage = null;
    this.lastQuotaKey = '';
    this.bots = new Map();
    this.agentToBotId = new Map();
    this.pendingSpawns = new Map();
  }

  ensureBotStarted(step, rawId, { role = '', type = '', tier = '', task = '', childSession = '', model = '' } = {}, out) {
    const cleanRaw = sanitizeId(rawId, '');
    if (!cleanRaw) return null;
    const mappedId = this.agentToBotId.get(cleanRaw) || cleanRaw;
    const cleanChild = sanitizeId(childSession, '');
    const cleanRole = safeText(role, 60);
    const cleanType = safeText(type, 40);
    const cleanTier = safeText(tier, 20);
    const cleanTask = safeText(task, 140);
    const cleanModel = safeText(model, 80);

    const existing = this.bots.get(mappedId);
    if (!existing) {
      const rec = {
        id: mappedId,
        role: cleanRole || cleanType || 'subagent',
        type: cleanType || 'worker',
        tier: cleanTier,
        task: cleanTask,
        childSession: cleanChild,
        model: cleanModel,
        status: 'running',
      };
      this.bots.set(mappedId, rec);
      if (cleanChild) this.agentToBotId.set(cleanChild, mappedId);
      out.push(this.base(step, 'bot.start', {
        id: rec.id,
        role: rec.role,
        type: rec.type,
        ...(rec.tier ? { tier: rec.tier } : {}),
        ...(rec.task ? { task: rec.task } : {}),
        ...(rec.childSession ? { childSession: rec.childSession } : {}),
        ...(rec.model ? { model: rec.model } : {}),
      }));
      return rec;
    }

    let enriched = false;
    if (cleanChild && existing.childSession !== cleanChild) {
      existing.childSession = cleanChild;
      this.agentToBotId.set(cleanChild, mappedId);
      enriched = true;
    }
    if (
      cleanRole
      && !GENERIC_ROLES.has(cleanRole.toLowerCase())
      && (GENERIC_ROLES.has(existing.role.toLowerCase()) || existing.role === existing.type)
      && existing.role !== cleanRole
    ) {
      existing.role = cleanRole;
      enriched = true;
    }
    if (cleanType && GENERIC_ROLES.has(existing.type.toLowerCase()) && !GENERIC_ROLES.has(cleanType.toLowerCase())) {
      existing.type = cleanType;
      enriched = true;
    }
    if (cleanTask && !existing.task) {
      existing.task = cleanTask;
      enriched = true;
    }
    if (cleanTier && !existing.tier) {
      existing.tier = cleanTier;
      enriched = true;
    }
    if (cleanModel && !existing.model) {
      existing.model = cleanModel;
      enriched = true;
    }
    if (enriched && existing.childSession) {
      out.push(this.base(step, 'bot.link', {
        id: existing.id,
        childSession: existing.childSession,
        ...(cleanRole ? { role: existing.role } : {}),
        ...(cleanType ? { type: existing.type } : {}),
        ...(cleanTask ? { task: existing.task } : {}),
        ...(cleanTier ? { tier: existing.tier } : {}),
        ...(existing.model ? { model: existing.model } : {}),
      }));
    }
    return existing;
  }

  finishBot(step, rawId, { ok = true, note = '' } = {}, out) {
    const cleanRaw = sanitizeId(rawId, '');
    if (!cleanRaw) return;
    const mappedId = this.agentToBotId.get(cleanRaw) || cleanRaw;
    let rec = this.bots.get(mappedId);
    if (!rec) {
      rec = this.ensureBotStarted(
        step,
        mappedId,
        { role: 'subagent', type: 'worker', childSession: UUID_RE.test(cleanRaw) ? cleanRaw : '' },
        out,
      );
      if (!rec) return;
    }
    const nextStatus = ok ? 'done' : 'failed';
    if (rec.status !== nextStatus) {
      rec.status = nextStatus;
      out.push(this.base(step, 'bot.end', { id: rec.id, ok: Boolean(ok), note: safeText(note, 140) }));
    }
  }

  parseAgentStatusMap(step, statusMap, out) {
    if (!statusMap || typeof statusMap !== 'object' || Array.isArray(statusMap)) return;
    for (const [rawAgentId, statusVal] of Object.entries(statusMap)) {
      const outcome = parseStatusOutcome(statusVal);
      if (outcome.terminal) {
        this.finishBot(step, rawAgentId, { ok: outcome.ok, note: outcome.note }, out);
      }
    }
  }

  stepTs(step) {
    return step.timestamp || step.created_at || new Date().toISOString();
  }

  base(step, kind, extra) {
    return {
      v: 1,
      ts: this.stepTs(step),
      session: this.sessionId,
      host: this.host,
      kind,
      ...extra,
    };
  }

  translate(step) {
    if (!step || typeof step !== 'object') return [];
    const out = [];

    if (step.type === 'world_state') {
      this.handleWorldState(step, step.state ? step : step.payload, out);
      return out;
    }

    const payload = step.payload;
    if (!payload || typeof payload !== 'object') return [];

    switch (step.type) {
      case 'session_meta':
        this.handleSessionMeta(step, payload, out);
        break;
      case 'turn_context':
        this.handleTurnContext(step, payload, out);
        break;
      case 'event_msg':
        this.handleEventMsg(step, payload, out);
        break;
      case 'response_item':
        this.handleResponseItem(step, payload, out);
        break;
      default:
        break;
    }

    return out;
  }

  handleWorldState(step, container, out) {
    const subagents = container?.state?.environments?.subagents;
    if (!subagents) return;
    if (typeof subagents === 'string') {
      for (const rawLine of subagents.split(/\r?\n/)) {
        const m = WORLD_SUBAGENT_LINE_RE.exec(rawLine);
        if (!m) continue;
        this.ensureBotStarted(step, m[1], { role: m[2], type: 'worker', childSession: m[1] }, out);
      }
      return;
    }
    if (Array.isArray(subagents)) {
      for (const entry of subagents) {
        if (!entry || typeof entry !== 'object') continue;
        const id = entry.id || entry.agent_id || entry.thread_id || '';
        const role = entry.nickname || entry.agent_nickname || entry.role || entry.agent_role || 'subagent';
        const type = entry.agent_role || entry.type || 'worker';
        this.ensureBotStarted(step, id, { role, type, childSession: id }, out);
      }
    }
  }

  handleSessionMeta(step, payload, out) {
    const id = payload.id || payload.session_id || '';
    const workspace = typeof payload.cwd === 'string' ? payload.cwd : '';
    const spawnMeta = payload.source?.subagent?.thread_spawn;
    const parentThreadId = sanitizeId(payload.parent_thread_id || spawnMeta?.parent_thread_id || '', '');
    const isSubagent = Boolean(parentThreadId || payload.thread_source === 'subagent' || payload.source?.subagent);
    const agentNickname = safeText(payload.agent_nickname || spawnMeta?.agent_nickname || '', 60);
    const agentRole = safeText(payload.agent_role || spawnMeta?.agent_role || '', 40);
    const modelProvider = typeof payload.model_provider === 'string' ? payload.model_provider : '';
    const contextWindow = Number.isFinite(payload.context_window) && payload.context_window > 0
      ? Math.round(payload.context_window)
      : null;
    const explicitModel = typeof payload.model === 'string' ? payload.model.trim() : '';

    if (explicitModel) this.model = explicitModel;
    if (workspace) this.workspace = workspace;
    if (parentThreadId) this.parentThreadId = parentThreadId;
    if (contextWindow) this.contextWindow = contextWindow;
    this.meta = { id, parentThreadId, isSubagent, agentNickname, agentRole, modelProvider, contextWindow };
    this.started = true;

    const model = explicitModel || this.model || '';
    out.push(this.base(step, 'session.start', {
      workspace,
      model,
      ...(contextWindow ? { contextWindow } : {}),
    }));
  }

  handleTurnContext(step, payload, out) {
    const nextModel = typeof payload.model === 'string' ? payload.model.trim() : '';
    const nextWorkspace = typeof payload.cwd === 'string' ? payload.cwd.trim() : '';
    if (payload.turn_id) this.turnId = String(payload.turn_id);

    let changed = false;
    if (nextModel && nextModel !== this.model) {
      this.model = nextModel;
      changed = true;
    }
    if (nextWorkspace && nextWorkspace !== this.workspace) {
      this.workspace = nextWorkspace;
      changed = true;
    }
    if (changed) {
      out.push(
        this.base(step, 'session.start', {
          ...(this.model ? { model: this.model } : {}),
          ...(this.workspace ? { workspace: this.workspace } : {}),
        }),
      );
    }
  }

  handleEventMsg(step, payload, out) {
    switch (payload.type) {
      case 'task_started':
        this.completed = false;
        if (Number.isFinite(payload.model_context_window) && payload.model_context_window > 0 && payload.model_context_window !== this.contextWindow) {
          this.contextWindow = Math.round(payload.model_context_window);
          out.push(this.base(step, 'session.start', { contextWindow: this.contextWindow }));
        }
        out.push(this.base(step, 'session.phase', { phase: 'running' }));
        break;
      case 'task_complete': {
        this.completed = true;
        out.push(this.base(step, 'session.phase', { phase: 'idle' }));
        const outcome = safeText(payload.last_agent_message, 260);
        if (outcome) out.push(this.base(step, 'session.summary', { lastOutcome: outcome }));
        break;
      }
      case 'turn_aborted':
        out.push(this.base(step, 'session.phase', { phase: 'idle' }));
        break;
      case 'thread_settings_applied': {
        const nextModel = typeof payload.thread_settings?.model === 'string' ? payload.thread_settings.model.trim() : '';
        if (nextModel && nextModel !== this.model) {
          this.model = nextModel;
          out.push(this.base(step, 'session.start', { model: this.model }));
        }
        break;
      }
      case 'collab_agent_spawn_begin':
      case 'collab_agent_spawn_end': {
        const childId = sanitizeId(payload.new_thread_id || payload.receiver_thread_id || payload.agent_id || '', '');
        const agentId = childId || sanitizeId(payload.call_id || '', '');
        if (agentId) {
          const role = payload.agent_nickname || payload.agent_role || 'subagent';
          const type = payload.agent_role || 'worker';
          const task = safeText(payload.prompt || payload.message || '', 140);
          this.ensureBotStarted(step, agentId, { role, type, task, childSession: childId }, out);
        }
        break;
      }
      case 'collab_waiting_begin': {
        const ids = payload.receiver_thread_ids || payload.ids || [];
        if (Array.isArray(ids)) {
          for (const rawId of ids) {
            const id = sanitizeId(rawId, '');
            if (id && UUID_RE.test(id)) {
              this.ensureBotStarted(step, id, { role: 'subagent', type: 'worker', childSession: id }, out);
            }
          }
        }
        break;
      }
      case 'collab_waiting_end':
        if (payload.statuses && typeof payload.statuses === 'object') {
          this.parseAgentStatusMap(step, payload.statuses, out);
        }
        break;
      case 'collab_close_end': {
        const agentId = sanitizeId(payload.receiver_thread_id || payload.agent_id || '', '');
        if (agentId) {
          this.finishBot(step, agentId, { ok: true, note: 'closed' }, out);
        }
        break;
      }
      case 'mcp_tool_call_end':
        this.handleMcpToolCallEnd(step, payload, out);
        break;
      case 'patch_apply_end': {
        this.callSeq += 1;
        const callId = sanitizeId(payload.call_id, `patch${this.callSeq}`);
        const files = payload.changes && typeof payload.changes === 'object'
          ? Object.keys(payload.changes).map((f) => path.basename(f)).slice(0, 3)
          : [];
        const summary = files.join(', ');
        out.push(this.base(step, 'tool.start', { id: callId, name: 'apply_patch', summary }));
        out.push(this.base(step, 'tool.end', { id: callId, ok: payload.success !== false, ms: null }));
        break;
      }
      case 'item_completed': {
        const item = payload.item;
        if (item && item.type === 'CommandExecution') {
          this.callSeq += 1;
          const callId = sanitizeId(item.id, `cmd${this.callSeq}`);
          const cmdRaw = Array.isArray(item.command) ? item.command.slice(-1)[0] || item.command.join(' ') : String(item.command || '');
          const summary = safeText(cmdRaw, 120);
          const ok = Number.isFinite(item.exit_code) ? item.exit_code === 0 : item.status !== 'failed';
          out.push(this.base(step, 'tool.start', { id: callId, name: 'shell', summary }));
          out.push(this.base(step, 'tool.end', { id: callId, ok, ms: null }));
        }
        break;
      }
      case 'context_compacted':
        out.push(this.base(step, 'context.event', { action: 'compact', source: 'codex' }));
        break;
      case 'token_count':
        this.handleTokenCount(step, payload, out);
        break;
      default:
        break;
    }
  }

  handleMcpToolCallEnd(step, payload, out) {
    const tool = typeof payload.invocation?.tool === 'string' ? payload.invocation.tool.trim() : '';
    if (!tool) return;
    this.callSeq += 1;
    const callId = sanitizeId(payload.call_id, `mcp${this.callSeq}`);
    const args = parseToolArgs(payload.invocation?.arguments);
    const dur = payload.duration;
    const ms = dur && typeof dur === 'object'
      ? Math.max(0, Math.round((Number(dur.secs) || 0) * 1000 + (Number(dur.nanos) || 0) / 1e6))
      : null;
    const okResult = payload.result?.Ok;
    const ok = Boolean(okResult) && okResult?.isError !== true && !payload.result?.Err;

    out.push(this.base(step, 'tool.start', {
      id: callId,
      name: tool,
      summary: summarizeToolCall(tool, args),
    }));
    out.push(this.base(step, 'tool.end', { id: callId, ok, ms }));
    this.extractToolSignals(step, tool, args, null, out);

    if (tool === 'orchestra_skill_route') {
      const text = okResult?.content?.[0]?.text;
      if (typeof text === 'string' && text.trim().startsWith('{')) {
        try {
          const parsed = JSON.parse(text);
          if (Array.isArray(parsed?.subtasks)) {
            for (const sub of parsed.subtasks) {
              const pName = sub?.primary?.name;
              if (typeof pName === 'string' && pName.trim()) {
                out.push(this.base(step, 'skill.assign', {
                  skill: safeText(pName.trim(), 80),
                  ...(typeof sub.query === 'string' && sub.query.trim() ? { subtask: safeText(sub.query, 100) } : {}),
                }));
              }
            }
          }
        } catch {
          // ignore unparseable MCP skill route output
        }
      }
    }
  }

  emitRateLimits(step, rateLimits, out) {
    if (!rateLimits || typeof rateLimits !== 'object' || Array.isArray(rateLimits)) return;
    const specs = [
      ['primary', '5h', 300],
      ['secondary', '7d', 10080],
    ];
    const windows = [];
    for (const [key, fallbackLabel, fallbackMinutes] of specs) {
      const w = rateLimits[key];
      if (!w || typeof w !== 'object' || Array.isArray(w)) continue;
      const usedNum = Number(w.used_percent);
      if (!Number.isFinite(usedNum)) continue;
      const usedPct = Number(Math.min(100, Math.max(0, usedNum)).toFixed(1));
      const remainingPct = Number((100 - usedPct).toFixed(1));
      const winMinRaw = Number(w.window_minutes);
      const windowMinutes = Number.isFinite(winMinRaw) && winMinRaw > 0 ? Math.round(winMinRaw) : fallbackMinutes;
      let label = fallbackLabel;
      if (windowMinutes >= 1440) label = `${Math.round(windowMinutes / 1440)}d`;
      else if (windowMinutes >= 60) label = `${Math.round(windowMinutes / 60)}h`;
      else if (windowMinutes > 0) label = `${windowMinutes}m`;
      let resetsAt = null;
      if (w.resets_at != null && w.resets_at !== '') {
        if (typeof w.resets_at === 'number' && Number.isFinite(w.resets_at)) {
          const msVal = w.resets_at < 1e12 ? w.resets_at * 1000 : w.resets_at;
          if (Math.abs(msVal) <= 8.64e15) {
            const d = new Date(msVal);
            if (Number.isFinite(d.getTime())) resetsAt = d.toISOString();
          }
        } else {
          const parsed = Date.parse(String(w.resets_at));
          if (Number.isFinite(parsed) && Math.abs(parsed) <= 8.64e15) resetsAt = new Date(parsed).toISOString();
        }
      }
      windows.push({
        id: key,
        label,
        usedPct,
        remainingPct,
        windowMinutes,
        resetsAt,
      });
    }
    if (!windows.length) return;
    const dedupKey = JSON.stringify(windows);
    if (dedupKey === this.lastQuotaKey) return;
    this.lastQuotaKey = dedupKey;
    out.push(this.base(step, 'quota.update', { provider: 'codex', windows }));
  }

  handleTokenCount(step, payload, out) {
    this.emitRateLimits(step, payload.rate_limits, out);
    const info = payload.info;
    if (!info || typeof info !== 'object') return;

    const totalU = info.total_token_usage && typeof info.total_token_usage === 'object' ? info.total_token_usage : null;
    const lastU = info.last_token_usage && typeof info.last_token_usage === 'object' ? info.last_token_usage : null;

    let rawInput = 0;
    let cacheRead = 0;
    let output = 0;
    let totalTokens = 0;

    if (totalU) {
      const tIn = Math.max(0, Number(totalU.input_tokens) || 0);
      const tCache = Math.max(0, Number(totalU.cached_input_tokens) || 0);
      const tOut = Math.max(0, Number(totalU.output_tokens) || 0);
      const tTotal = Math.max(0, Number(totalU.total_tokens) || 0);

      if (this.prevTotalUsage) {
        const p = this.prevTotalUsage;
        if (tIn === p.rawInput && tCache === p.cacheRead && tOut === p.output) return;
        if (tIn >= p.rawInput && tCache >= p.cacheRead && tOut >= p.output) {
          rawInput = tIn - p.rawInput;
          cacheRead = tCache - p.cacheRead;
          output = tOut - p.output;
          totalTokens = tTotal >= p.total ? tTotal - p.total : 0;
          this.prevTotalUsage = { rawInput: tIn, cacheRead: tCache, output: tOut, total: tTotal };
        } else {
          this.prevTotalUsage = { rawInput: tIn, cacheRead: tCache, output: tOut, total: tTotal };
          const src = lastU || totalU;
          rawInput = Math.max(0, Number(src.input_tokens) || 0);
          cacheRead = Math.max(0, Number(src.cached_input_tokens) || 0);
          output = Math.max(0, Number(src.output_tokens) || 0);
          totalTokens = Math.max(0, Number(src.total_tokens) || 0);
        }
      } else {
        this.prevTotalUsage = { rawInput: tIn, cacheRead: tCache, output: tOut, total: tTotal };
        rawInput = tIn;
        cacheRead = tCache;
        output = tOut;
        totalTokens = tTotal;
      }
    } else if (lastU) {
      rawInput = Math.max(0, Number(lastU.input_tokens) || 0);
      cacheRead = Math.max(0, Number(lastU.cached_input_tokens) || 0);
      output = Math.max(0, Number(lastU.output_tokens) || 0);
      totalTokens = Math.max(0, Number(lastU.total_tokens) || 0);
    } else {
      return;
    }

    if (rawInput === 0 && cacheRead === 0 && output === 0) return;

    const counts = normalizeTokenCounts(rawInput, cacheRead, output, totalTokens);
    out.push(
      this.base(step, 'usage', {
        model: this.model,
        ...counts,
      }),
    );
  }

  handleResponseItem(step, payload, out) {
    switch (payload.type) {
      case 'message': {
        const rawText = extractMessageText(payload.content);
        if (payload.role === 'user' && /<subagent_notification>/i.test(rawText)) {
          SUBAGENT_NOTIF_RE.lastIndex = 0;
          let m;
          while ((m = SUBAGENT_NOTIF_RE.exec(rawText))) {
            try {
              const notif = JSON.parse(m[1]);
              const agentId = sanitizeId(notif?.agent_path || notif?.agent_id || notif?.thread_id || '', '');
              if (agentId) {
                const outcome = parseStatusOutcome(notif?.status);
                if (outcome.terminal) {
                  this.finishBot(step, agentId, { ok: outcome.ok, note: outcome.note }, out);
                }
              }
            } catch {
              // ignore malformed notification JSON
            }
          }
          break;
        }
        if (!this.memoryInjected && rawText.includes('[team-memory]')) {
          this.memoryInjected = true;
          out.push(this.base(step, 'memory.activity', { action: 'inject', target: 'MEMORY.md', detail: 'SessionStart hook' }));
        }
        if (payload.role === 'user') {
          const cleaned = cleanUserMessage(rawText);
          const ask = safeText(cleaned, 160);
          if (!this.titleSet) {
            const title = safeText(cleaned, 140);
            if (title) {
              this.titleSet = true;
              out.push(this.base(step, 'session.start', { title }));
            }
          }
          if (ask) out.push(this.base(step, 'session.summary', { lastAsk: ask }));
        } else if (payload.role === 'assistant') {
          const outcome = safeText(rawText, 260);
          if (outcome) out.push(this.base(step, 'session.summary', { lastOutcome: outcome }));
        }
        break;
      }
      case 'custom_tool_call':
      case 'function_call':
        this.handleToolCall(step, payload, out);
        break;
      case 'custom_tool_call_output':
      case 'function_call_output':
        this.handleToolOutput(step, payload, out);
        break;
      default:
        break;
    }
  }

  handleToolCall(step, payload, out) {
    this.callSeq += 1;
    const callId = sanitizeId(payload.call_id || payload.id, `c${this.callSeq}`);
    const name = String(payload.name || 'tool');
    const rawArgs = payload.input ?? payload.arguments;
    const args = parseToolArgs(rawArgs);
    const tsMs = Date.parse(this.stepTs(step));

    const isSpawn = /^(?:multi_agent_v1__)?spawn_agent$/i.test(name);
    const isClose = /^(?:multi_agent_v1__)?close_agent$/i.test(name);
    const closeTarget = isClose ? sanitizeId(args.id || args.agent_id || '', '') : '';

    this.pendingCalls.set(callId, {
      id: callId,
      name,
      isSpawn,
      closeTarget,
      startedAtMs: Number.isFinite(tsMs) ? tsMs : null,
    });
    this.pendingOrder.push(callId);
    while (this.pendingOrder.length > 200) {
      const oldest = this.pendingOrder.shift();
      this.pendingCalls.delete(oldest);
    }

    if (isSpawn) {
      const role = args.nickname || args.agent_type || args.role || 'subagent';
      const type = args.agent_type || args.role || 'worker';
      const task = safeText(args.message || args.prompt || args.task || '', 140);
      const model = typeof args.model === 'string' ? safeText(args.model.trim(), 80) : '';
      this.pendingSpawns.set(callId, { role, type, task, model });
      this.ensureBotStarted(step, callId, { role, type, task, model }, out);
    }

    out.push(
      this.base(step, 'tool.start', {
        id: callId,
        name,
        summary: summarizeToolCall(name, args),
      }),
    );

    this.extractToolSignals(step, name, args, rawArgs, out);
  }

  extractToolSignals(step, name, args, rawArgs, out) {
    const texts = collectStrings(args);
    if (typeof rawArgs === 'string' && rawArgs && !texts.includes(rawArgs)) texts.push(rawArgs);

    const seenSkills = new Set();
    const seenMemReads = new Set();
    let seenCmd = false;
    const isWriteTool = WRITE_TOOL_RE.test(name);

    for (const txt of texts) {
      SKILL_PATH_RE.lastIndex = 0;
      let sm;
      while ((sm = SKILL_PATH_RE.exec(txt))) {
        const skill = safeText(sm[1], 80);
        if (skill && !seenSkills.has(skill)) {
          seenSkills.add(skill);
          out.push(this.base(step, 'skill.assign', { skill }));
        }
      }

      if (!isWriteTool) {
        for (const re of [MEMORY_QUOTED_RE, MEMORY_PLAIN_RE]) {
          re.lastIndex = 0;
          let mm;
          while ((mm = re.exec(txt))) {
            const target = mm[1].replace(/\\/g, '/');
            if (target && !seenMemReads.has(target)) {
              seenMemReads.add(target);
              out.push(this.base(step, 'memory.activity', { action: 'read', target }));
            }
          }
        }
      }

      if (!seenCmd) {
        const cm = TEAM_MEMORY_CMD_RE.exec(txt);
        if (cm) {
          seenCmd = true;
          out.push(
            this.base(step, 'memory.activity', {
              action: 'cmd',
              target: cm[1].toLowerCase(),
              detail: summarizeToolCall(name, args),
            }),
          );
        }
      }
    }
  }

  handleToolOutput(step, payload, out) {
    let callId = sanitizeId(payload.call_id || payload.id, '');
    let started = callId ? this.pendingCalls.get(callId) : null;

    if (!callId && this.pendingOrder.length > 0) {
      callId = this.pendingOrder.shift();
      started = this.pendingCalls.get(callId) || null;
    } else if (callId) {
      const idx = this.pendingOrder.indexOf(callId);
      if (idx !== -1) this.pendingOrder.splice(idx, 1);
    }
    if (!callId) return;
    this.pendingCalls.delete(callId);

    const endMs = Date.parse(this.stepTs(step));
    const ms =
      started?.startedAtMs != null && Number.isFinite(endMs)
        ? Math.max(0, Math.round(endMs - started.startedAtMs))
        : null;
    const ok = !outputLooksFailed(payload.output);

    out.push(
      this.base(step, 'tool.end', {
        id: callId,
        ok,
        ms,
      }),
    );

    const spawnMeta = this.pendingSpawns.get(callId);
    if (spawnMeta) this.pendingSpawns.delete(callId);

    if (started?.closeTarget && ok) {
      this.finishBot(step, started.closeTarget, { ok: true, note: 'closed' }, out);
    }

    for (const obj of collectJsonObjectsFromOutput(payload.output)) {
      const agentId = sanitizeId(obj.agent_id || (spawnMeta ? obj.thread_id : ''), '');
      if (agentId) {
        if (spawnMeta) {
          this.agentToBotId.set(agentId, callId);
          this.ensureBotStarted(step, callId, {
            role: obj.nickname || spawnMeta.role,
            type: obj.agent_role || spawnMeta.type,
            task: spawnMeta.task,
            childSession: agentId,
            model: (typeof obj.model === 'string' && obj.model.trim()) || spawnMeta.model || '',
          }, out);
        } else {
          this.ensureBotStarted(step, agentId, {
            role: obj.nickname || obj.agent_role || 'subagent',
            type: obj.agent_role || 'worker',
            childSession: agentId,
            model: typeof obj.model === 'string' ? obj.model.trim() : '',
          }, out);
        }
      }
      if (obj.status && typeof obj.status === 'object' && !Array.isArray(obj.status)) {
        this.parseAgentStatusMap(step, obj.status, out);
      }
      if (obj.statuses && typeof obj.statuses === 'object' && !Array.isArray(obj.statuses)) {
        this.parseAgentStatusMap(step, obj.statuses, out);
      }
    }
  }
}
