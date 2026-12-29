// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Zcode adapter: translates Zcode CLI model_io rollout JSONL records into dispatch events.
//
// Each line in ~/.zcode/cli/rollout/model-io-sess_<uuid>.jsonl represents a completed
// model turn with request.messages, response.toolCalls, response.usage, response.text,
// and response.finishReason.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeText, sanitizeId, summarizeToolCall, unwrapArg, unwrapArgs } from '../../dispatch-hub/schema.mjs';
import { homeDir } from '../../dispatch-hub/store.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {
  DatabaseSync = null;
}

const zcodeDbCache = new Map();

function readZcodeParentFromDb(rolloutFile, sessionId) {
  if (!DatabaseSync || !rolloutFile || !sessionId) return '';
  const rolloutDir = path.dirname(path.resolve(rolloutFile));
  if (path.basename(rolloutDir).toLowerCase() !== 'rollout') return '';
  const cliDir = path.dirname(rolloutDir);
  const dbPath = path.join(cliDir, 'db', 'db.sqlite');
  const parts = [];
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      const st = fs.statSync(p);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch {
      parts.push('-');
    }
  }
  if (parts[0] === '-') return '';
  const fp = parts.join('|');
  const cacheKey = `${dbPath}|${sessionId}`;
  const cached = zcodeDbCache.get(cacheKey);
  if (cached && cached.fp === fp) return cached.parentId;
  let db;
  let parentId = cached?.parentId || '';
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const row = db.prepare('SELECT parent_id FROM session WHERE id = ?').get(sessionId);
    parentId = sanitizeId(row?.parent_id || '', '');
    zcodeDbCache.set(cacheKey, { fp, parentId });
  } catch {
    zcodeDbCache.set(cacheKey, { fp, parentId });
    return parentId;
  } finally {
    if (db) {
      try { db.close(); } catch {}
    }
  }
  return parentId;
}

export function zcodeRolloutDir(env = process.env, home = os.homedir()) {
  if (env.ZCODE_ROLLOUT_DIR) return path.resolve(env.ZCODE_ROLLOUT_DIR);
  const zHome = env.ZCODE_HOME || path.join(env.HOME || env.USERPROFILE || home, '.zcode');
  return path.join(zHome, 'cli', 'rollout');
}

export function zcodeTranscriptPath(rolloutDir, sessionId) {
  return path.join(rolloutDir, `model-io-${sessionId}.jsonl`);
}

export function resolveZcodeTranscriptFile(rolloutDir, sessionId) {
  if (!rolloutDir || !sessionId) return '';
  const candidate = zcodeTranscriptPath(rolloutDir, sessionId);
  try {
    return fs.existsSync(candidate) && fs.statSync(candidate).isFile() ? candidate : '';
  } catch {
    return '';
  }
}

export function readZcodeSessionMeta(file) {
  if (!file || typeof file !== 'string') return null;
  const base = path.basename(file, '.jsonl');
  const id = base.startsWith('model-io-') ? base.slice('model-io-'.length) : base;
  let rec = null;
  let fd;
  try {
    fd = fs.openSync(file, 'r');
    const chunkSize = 16 * 1024;
    const maxBytes = 256 * 1024;
    const parts = [];
    let offset = 0;
    while (offset < maxBytes) {
      const buf = Buffer.alloc(chunkSize);
      const n = fs.readSync(fd, buf, 0, buf.length, offset);
      if (n <= 0) break;
      const slice = buf.subarray(0, n);
      const nl = slice.indexOf(0x0a);
      if (nl >= 0) {
        parts.push(slice.subarray(0, nl));
        break;
      }
      parts.push(slice);
      offset += n;
    }
    const firstLine = Buffer.concat(parts).toString('utf8').trim();
    if (firstLine.startsWith('{')) {
      rec = JSON.parse(firstLine);
    }
  } catch {
    rec = null;
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
  let parentThreadId = sanitizeId(
    rec?.parentSessionId || rec?.parent_session_id || rec?.parentId || rec?.metadata?.parentSessionId || '',
    '',
  );
  if (!parentThreadId && id) {
    parentThreadId = readZcodeParentFromDb(file, id);
  }
  const isSubagent = id.startsWith('sess_subagent_') || Boolean(parentThreadId);
  const agentNickname = safeText(rec?.agentName || rec?.nickname || rec?.subagentType || rec?.role || '', 60);
  const agentRole = safeText(rec?.subagentType || rec?.role || 'worker', 40);
  return { id, isSubagent, parentThreadId, agentNickname, agentRole };
}

/** Most recently written Zcode rollout transcripts first. */
export function listZcodeTranscripts(rolloutDir, { limit = 12 } = {}) {
  if (!rolloutDir || limit <= 0) return [];
  let names;
  try {
    names = fs.readdirSync(rolloutDir);
  } catch {
    return [];
  }

  const sessions = [];
  let noSession = null;

  for (const name of names) {
    if (!name.startsWith('model-io-') || !name.endsWith('.jsonl')) continue;
    const id = name.slice('model-io-'.length, -'.jsonl'.length);
    if (!sanitizeId(id)) continue;

    const file = path.join(rolloutDir, name);
    let st;
    try {
      st = fs.statSync(file);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }

    const entry = { id, file, mtimeMs: st.mtimeMs, size: st.size };
    if (name === 'model-io-no-session.jsonl') {
      noSession = entry;
    } else if (name.startsWith('model-io-sess_')) {
      sessions.push(entry);
    }
  }

  const chosen = sessions.length > 0 ? sessions : noSession ? [noSession] : [];
  return chosen.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

function normWinOrPosixPath(p) {
  if (!p || typeof p !== 'string') return '';
  return path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function readFileSnippet(file, maxBytes = 32 * 1024) {
  let fd;
  try {
    const st = fs.statSync(file);
    fd = fs.openSync(file, 'r');
    const headLen = Math.min(st.size, maxBytes);
    const head = Buffer.alloc(headLen);
    fs.readSync(fd, head, 0, headLen, 0);
    let tailText = '';
    if (st.size > headLen) {
      const tailLen = Math.min(st.size - headLen, maxBytes);
      const tail = Buffer.alloc(tailLen);
      fs.readSync(fd, tail, 0, tailLen, st.size - tailLen);
      tailText = tail.toString('utf8');
    }
    return head.toString('utf8') + '\n' + tailText;
  } catch {
    return '';
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

/**
 * Resolves the most appropriate active top-level Zcode session ID.
 * Priority:
 *  1. Hook-recorded active session for projectDir ($ORCHESTRA_KIT_HOME/telemetry/active-sessions-zcode.json, <= 2h)
 *  2. Rollout snippet matching normalized projectDir (excluding subagents)
 *  3. Sticky preferSessionId if it still exists as a non-subagent rollout
 *  4. Newest non-subagent rollout
 */
export function resolveActiveZcodeSession({ env = process.env, projectDir = '', preferSessionId = '' } = {}) {
  const dir = zcodeRolloutDir(env);
  const all = listZcodeTranscripts(dir, { limit: 16 }).filter(
    (item) => item.id && item.id !== 'no-session' && !item.id.startsWith('sess_subagent_'),
  );
  const target = projectDir ? normWinOrPosixPath(projectDir) : '';
  const targetBase = target ? path.posix.basename(target) : '';

  if (target) {
    try {
      const stateFile = path.join(homeDir(env), 'telemetry', 'active-sessions-zcode.json');
      if (fs.existsSync(stateFile)) {
        const reg = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
        const rec = reg?.byCwd?.[target];
        if (rec?.session && Date.now() - Number(rec.ts || 0) <= 2 * 3600_000) {
          return sanitizeId(rec.session, '');
        }
      }
    } catch {
      // ignore missing or malformed hook registry
    }
  }

  if (target && all.length > 0) {
    const exactMatches = [];
    const baseMatches = [];
    for (const item of all) {
      const raw = readFileSnippet(item.file).replace(/\\\\/g, '/').replace(/\\/g, '/').toLowerCase();
      if (!raw) continue;
      if (raw.includes(target)) exactMatches.push(item);
      else if (targetBase && targetBase.length >= 4 && raw.includes(targetBase)) baseMatches.push(item);
    }
    if (exactMatches.length > 0) return exactMatches[0].id;
    if (baseMatches.length === 1) return baseMatches[0].id;
  }

  if (preferSessionId && all.some((item) => item.id === preferSessionId)) {
    return preferSessionId;
  }
  return all[0]?.id || '';
}

function cleanZcodeUserText(text) {
  let s = String(text || '');
  s = s.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '');
  s = s.replace(/<environment_context>[\s\S]*?<\/environment_context>/gi, '');
  s = s.replace(/<ide_opened_file>[\s\S]*?<\/ide_opened_file>/gi, '');
  s = s.replace(/<turn_aborted>[\s\S]*?<\/turn_aborted>/gi, '');
  return s.replace(/\s+/g, ' ').trim();
}

function extractMessageText(msg) {
  if (!msg || typeof msg !== 'object') return '';
  const c = msg.content;
  if (typeof c === 'string') return c.trim();
  if (Array.isArray(c)) {
    const parts = [];
    for (const part of c) {
      if (typeof part === 'string') {
        if (part.trim()) parts.push(part.trim());
      } else if (part && typeof part === 'object') {
        const t = String(part.type || '').toLowerCase();
        if ((!t || t === 'text' || t === 'input_text') && typeof part.text === 'string' && part.text.trim()) {
          parts.push(part.text.trim());
        }
      }
    }
    return parts.join(' ').trim();
  }
  if (typeof msg.text === 'string') return msg.text.trim();
  return '';
}

function extractUserTexts(messages) {
  if (!Array.isArray(messages)) return [];
  const texts = [];
  for (const msg of messages) {
    if (msg?.role !== 'user') continue;
    const raw = extractMessageText(msg);
    const cleaned = cleanZcodeUserText(raw);
    if (cleaned) texts.push(cleaned);
  }
  return texts;
}

function skillFromPath(p) {
  const m = /[\\/]([^\\/]+)[\\/]SKILL\.md$/i.exec(String(p || ''));
  return m ? m[1] : '';
}

function memoryRelFromPath(p) {
  const m = /[\\/]\.agents[\\/]memory[\\/](.+\.md)$/i.exec(String(p || ''));
  return m ? m[1].replace(/\\/g, '/') : '';
}

function parseToolInput(raw) {
  const parsed = typeof raw === 'string' ? unwrapArg(raw) : raw;
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? unwrapArgs(parsed) : {};
}

function firstInputString(obj, keys) {
  for (const k of keys) {
    const v = obj[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

export class ZcodeStepTranslator {
  constructor({ sessionId = 'default', host = 'zcode' } = {}) {
    this.sessionId = sessionId;
    this.host = host;
    this.reset();
  }

  reset() {
    this.started = false;
    this.hasTitle = false;
    this.seenUserTurns = 0;
    this.lastAsk = '';
    this.turnSeq = 0;
  }

  base(rec, kind, extra) {
    const ts = rec.completedAt || rec.startedAt || new Date().toISOString();
    const session = sanitizeId(rec.sessionId, '') || this.sessionId;
    return { v: 1, ts, session, host: this.host, kind, ...extra };
  }

  translate(rec) {
    if (!rec || typeof rec !== 'object') return [];
    if (!rec.request && !rec.response) return [];

    this.turnSeq += 1;
    const out = [];
    const model = rec.response?.modelId || rec.model?.modelId || '';
    const userTexts = extractUserTexts(rec.request?.messages);
    const firstAsk = userTexts[0] || '';
    const latestAsk = userTexts.at(-1) || '';
    const title = firstAsk ? safeText(firstAsk, 140) : '';

    if (!this.started || (!this.hasTitle && title)) {
      this.started = true;
      if (title) this.hasTitle = true;
      out.push(this.base(rec, 'session.start', { title, model }));
    }

    const askText = safeText(latestAsk, 160);
    if (askText && (userTexts.length > this.seenUserTurns || askText !== this.lastAsk)) {
      this.seenUserTurns = userTexts.length;
      this.lastAsk = askText;
      out.push(this.base(rec, 'session.summary', { lastAsk: askText }));
    }

    const calls = Array.isArray(rec.response?.toolCalls) ? rec.response.toolCalls : [];
    const ms = Number.isFinite(rec.durationMs) ? rec.durationMs : null;

    calls.forEach((c, idx) => {
      if (!c || typeof c !== 'object') return;
      const name = String(c.name || 'tool');
      const fallbackId = `zc-${sanitizeId(rec.turnId || rec.requestId, '') || this.turnSeq}-${idx}`.slice(0, 80);
      const id = sanitizeId(c.id, fallbackId);
      const input = parseToolInput(c.input ?? c.args ?? c.arguments);

      out.push(
        this.base(rec, 'tool.start', {
          id,
          name,
          summary: summarizeToolCall(name, input),
        }),
      );

      this.detectActivity(rec, name, input, out);

      out.push(
        this.base(rec, 'tool.end', {
          id,
          ok: !(c.isError || c.error),
          ms,
        }),
      );
    });

    const u = rec.response?.usage;
    if (u && typeof u === 'object') {
      out.push(
        this.base(rec, 'usage', {
          model,
          input: u.inputTokens || 0,
          cacheRead: u.cacheReadTokens || 0,
          output: u.outputTokens || 0,
        }),
      );
    }

    const phase = rec.response?.finishReason === 'tool-calls' ? 'running' : 'idle';
    out.push(this.base(rec, 'session.phase', { phase }));

    const outcome = safeText(rec.response?.text, 260);
    if (outcome) {
      out.push(this.base(rec, 'session.summary', { lastOutcome: outcome }));
    }

    return out;
  }

  detectActivity(rec, name, input, out) {
    if (/(?:read|view|open|cat)/i.test(name) && !/(?:write|edit|create|delete|remove)/i.test(name)) {
      const p = firstInputString(input, ['Path', 'path', 'file_path', 'filePath', 'TargetFile', 'file']);
      const skill = skillFromPath(p);
      if (skill) out.push(this.base(rec, 'skill.assign', { skill }));
      const memRel = memoryRelFromPath(p);
      if (memRel) out.push(this.base(rec, 'memory.activity', { action: 'read', target: memRel }));
    } else if (/^(?:run_command|bash|shell|exec|execute|exec_command|execute_command|run_shell|terminal)$/i.test(name)) {
      const cmd = firstInputString(input, ['CommandLine', 'command', 'cmd', 'script']);
      const cmdMatch = /team-memory(?:\.mjs)?\s+([a-z-]+)/i.exec(cmd);
      if (cmdMatch) {
        out.push(
          this.base(rec, 'memory.activity', {
            action: 'cmd',
            target: cmdMatch[1].toLowerCase(),
            detail: summarizeToolCall(name, input),
          }),
        );
      }
    }
  }
}
