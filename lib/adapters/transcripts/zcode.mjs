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

export function zcodeRolloutDir(env = process.env, home = os.homedir()) {
  if (env.ZCODE_ROLLOUT_DIR) return path.resolve(env.ZCODE_ROLLOUT_DIR);
  const zHome = env.ZCODE_HOME || path.join(env.HOME || env.USERPROFILE || home, '.zcode');
  return path.join(zHome, 'cli', 'rollout');
}

export function zcodeTranscriptPath(rolloutDir, sessionId) {
  return path.join(rolloutDir, `model-io-${sessionId}.jsonl`);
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
    const text = extractMessageText(msg);
    if (text) texts.push(text);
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
