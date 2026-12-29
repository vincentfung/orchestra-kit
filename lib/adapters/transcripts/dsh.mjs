// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// DeepSeekHarness (dsh) transcript adapter: reads ~/.dsh/sessions/**/session.v4.jsonl.zstd
// using Node >=22/24 built-in zlib.zstdDecompressSync (zero third-party dependencies).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { safeText, sanitizeId, summarizeToolCall, unwrapArg, unwrapArgs } from '../../dispatch-hub/schema.mjs';

const MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
const SESSION_DIR_RE = /^session-([A-Za-z0-9._-]+)$/;

export function dshSessionsDir(env = process.env, home = os.homedir()) {
  if (env.DSH_SESSIONS_DIR) return path.resolve(env.DSH_SESSIONS_DIR);
  const dshHome = env.DSH_HOME || path.join(env.HOME || env.USERPROFILE || home, '.dsh');
  return path.join(dshHome, 'sessions');
}

export function listDshTranscripts(sessionsDir, { limit = 12 } = {}) {
  if (!sessionsDir || !fs.existsSync(sessionsDir)) return [];
  const found = [];

  const scanWorkspace = (wsDir) => {
    let entries;
    try {
      entries = fs.readdirSync(wsDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory()) continue;
      const m = SESSION_DIR_RE.exec(e.name);
      if (!m) continue;
      const id = sanitizeId(m[1], '');
      if (!id) continue;
      const sessionRoot = path.join(wsDir, e.name);
      for (const candidate of ['session.v4.jsonl.zstd', 'session.jsonl', 'session.v4.jsonl']) {
        const file = path.join(sessionRoot, candidate);
        try {
          const st = fs.statSync(file);
          if (st.isFile()) {
            found.push({ id, file, mtimeMs: st.mtimeMs, size: st.size });
            break;
          }
        } catch {
          // try next candidate
        }
      }
    }
  };

  try {
    for (const entry of fs.readdirSync(sessionsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const full = path.join(sessionsDir, entry.name);
      if (SESSION_DIR_RE.test(entry.name)) {
        scanWorkspace(sessionsDir);
        break;
      }
      scanWorkspace(full);
    }
  } catch {
    return [];
  }

  const max = Math.max(0, Math.floor(Number(limit) || 0));
  if (max === 0) return [];
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, max);
}

export function resolveDshTranscriptFile(sessionsDir, sessionId) {
  if (!sessionsDir || !sessionId) return '';
  const target = String(sessionId).trim().toLowerCase().replace(/^session-/, '');
  if (!target) return '';
  const match = listDshTranscripts(sessionsDir, { limit: 200 }).find(
    (item) => item.id.toLowerCase() === target,
  );
  return match ? match.file : '';
}

/** Incremental reader compatible with JsonlTail.poll() for .zstd and plain .jsonl files. */
export class ZstdJsonlTail {
  constructor(file, onRecord, onReset = () => {}) {
    this.file = file;
    this.onRecord = onRecord;
    this.onReset = onReset;
    this.lastMtimeMs = -1;
    this.lastSize = -1;
    this.processedLines = 0;
  }

  poll() {
    let st;
    try {
      st = fs.statSync(this.file);
    } catch {
      return 0;
    }
    if (st.mtimeMs === this.lastMtimeMs && st.size === this.lastSize) return 0;
    if (st.size <= 0 || st.size > MAX_COMPRESSED_BYTES) return 0;

    let text = '';
    try {
      const raw = fs.readFileSync(this.file);
      if (this.file.endsWith('.zstd')) {
        if (typeof zlib.zstdDecompressSync !== 'function') return 0;
        text = zlib.zstdDecompressSync(raw, { maxOutputLength: 32 * 1024 * 1024 }).toString('utf8');
      } else {
        text = raw.toString('utf8');
      }
    } catch {
      return 0;
    }

    this.lastMtimeMs = st.mtimeMs;
    this.lastSize = st.size;

    const endsWithNewline = text.endsWith('\n');
    const lines = text.split(/\r?\n/).filter((l) => l.trim().length > 0);
    if (lines.length < this.processedLines) {
      this.processedLines = 0;
      this.onReset();
    }

    let count = 0;
    let nextProcessed = lines.length;
    for (let i = this.processedLines; i < lines.length; i += 1) {
      let rec;
      try {
        rec = JSON.parse(lines[i]);
      } catch {
        // Hold back an incomplete trailing line without trailing newline for the next poll
        if (!endsWithNewline && i === lines.length - 1) {
          nextProcessed = i;
        }
        continue;
      }
      this.onRecord(rec);
      count += 1;
    }
    this.processedLines = nextProcessed;
    return count;
  }
}

function extractText(content) {
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : part?.text || part?.content || ''))
      .filter(Boolean)
      .join(' ')
      .trim();
  }
  if (content && typeof content === 'object') {
    return String(content.text || content.content || '').trim();
  }
  return '';
}

function skillFromPath(p) {
  const m = /[\\/]([^\\/]+)[\\/]SKILL\.md$/i.exec(String(p || ''));
  return m ? m[1] : '';
}

function memoryRelFromPath(p) {
  const m = /[\\/]\.agents[\\/]memory[\\/](.+\.md)$/i.exec(String(p || ''));
  return m ? m[1].replace(/\\/g, '/') : '';
}

export class DshStepTranslator {
  constructor({ sessionId = 'default', host = 'dsh' } = {}) {
    this.sessionId = sessionId;
    this.host = host;
    this.reset();
  }

  reset() {
    this.model = '';
    this.titleSet = false;
    this.callStartedAt = new Map();
    this.seq = 0;
  }

  translate(rec) {
    if (!rec || typeof rec !== 'object') return [];
    const ts = rec.time || rec.createdAt || new Date().toISOString();
    const base = { ts, session: this.sessionId, host: this.host };
    const out = [];
    const data = rec.data && typeof rec.data === 'object' ? rec.data : {};

    switch (rec.type) {
      case 'session': {
        out.push({
          ...base,
          kind: 'session.start',
          workspace: safeText(rec.cwd || '', 140),
        });
        break;
      }
      case 'session/title': {
        const title = safeText(data.title || '', 140);
        if (title) {
          this.titleSet = true;
          out.push({ ...base, kind: 'session.start', title });
        }
        break;
      }
      case 'request/context': {
        if (data.model) {
          this.model = safeText(data.model, 80);
          out.push({ ...base, kind: 'session.start', model: this.model });
        }
        break;
      }
      case 'turn/start':
        out.push({ ...base, kind: 'session.phase', phase: 'running' });
        break;
      case 'turn/end':
        out.push({ ...base, kind: 'session.phase', phase: 'idle' });
        break;
      case 'user/message': {
        const txt = extractText(data.content);
        if (txt) {
          if (!this.titleSet) {
            this.titleSet = true;
            out.push({ ...base, kind: 'session.start', title: safeText(txt, 140) });
          }
          out.push({ ...base, kind: 'session.summary', lastAsk: safeText(txt, 160) });
        }
        break;
      }
      case 'assistant/message': {
        const msgModel = safeText(data.model, 80) || safeText(data.message?.model, 80);
        if (msgModel && msgModel !== this.model) {
          this.model = msgModel;
          out.push({ ...base, kind: 'session.start', model: msgModel });
        }
        const u = data.usage;
        if (u && typeof u === 'object') {
          const input = Number(u.inputTokens || 0) || 0;
          const cacheRead = Number(u.cacheReadTokens || 0) || 0;
          const output = Number(u.outputTokens || 0) || 0;
          if (input + cacheRead + output > 0) {
            out.push({
              ...base,
              kind: 'usage',
              model: msgModel || this.model,
              input,
              cacheRead,
              output,
            });
          }
        }
        const txt = extractText(data.message?.content);
        if (txt) {
          out.push({ ...base, kind: 'session.summary', lastOutcome: safeText(txt, 260) });
        }
        break;
      }
      case 'tool/call': {
        this.seq += 1;
        const callId = sanitizeId(data.callId || `dsh-${this.seq}`, `dsh-${this.seq}`);
        const name = safeText(data.name || 'tool', 80);
        const decoded = unwrapArg(data.arguments);
        const args = decoded && typeof decoded === 'object' ? unwrapArgs(decoded) : {};
        const tMs = Date.parse(ts);
        if (Number.isFinite(tMs)) this.callStartedAt.set(callId, tMs);

        out.push({
          ...base,
          kind: 'tool.start',
          id: callId,
          name,
          summary: summarizeToolCall(name, args),
        });

        const pathCandidate = args?.path || args?.Path || args?.file || args?.TargetFile || '';
        const skill = skillFromPath(pathCandidate) || (name === 'skill' && args?.name ? safeText(args.name, 60) : '');
        if (skill) out.push({ ...base, kind: 'skill.assign', skill });
        const memRel = memoryRelFromPath(pathCandidate);
        if (memRel) out.push({ ...base, kind: 'memory.activity', action: 'read', target: memRel });
        const cmd = String(args?.command || args?.CommandLine || args?.cmd || '');
        if (/team-memory\.mjs\b/.test(cmd)) {
          const act = /\b(save|propose|slice|search|init)\b/.exec(cmd)?.[1] || 'cmd';
          out.push({ ...base, kind: 'memory.activity', action: 'cmd', target: act, detail: safeText(cmd, 120) });
        }
        break;
      }
      case 'tool/result': {
        const msg = data.message && typeof data.message === 'object' ? data.message : {};
        const callId = sanitizeId(msg.toolCallId || `dsh-${this.seq}`, `dsh-${this.seq}`);
        const endMs = Date.parse(ts);
        const startMs = this.callStartedAt.get(callId);
        this.callStartedAt.delete(callId);
        const ms = Number.isFinite(endMs) && Number.isFinite(startMs) ? Math.max(0, endMs - startMs) : undefined;
        out.push({
          ...base,
          kind: 'tool.end',
          id: callId,
          ok: msg.isError !== true,
          ...(ms !== undefined ? { ms } : {}),
        });
        break;
      }
      default:
        break;
    }
    return out;
  }
}
