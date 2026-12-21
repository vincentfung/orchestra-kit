// Codex rollout JSONL adapter: discovers Codex CLI session transcripts and
// translates Codex 0.174.0 rollout steps into normalized dispatch events.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeText, sanitizeId, summarizeToolCall, unwrapArg, unwrapArgs } from '../../dispatch-hub/schema.mjs';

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
    /^error:/im.test(head)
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
    this.meta = null;
    this.started = false;
    this.titleSet = false;
    this.memoryInjected = false;
    this.callSeq = 0;
    this.pendingCalls = new Map();
    this.pendingOrder = [];
    this.prevTotalUsage = null;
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
    const payload = step.payload;
    if (!payload || typeof payload !== 'object') return [];
    const out = [];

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

  handleSessionMeta(step, payload, out) {
    const id = payload.id || payload.session_id || '';
    const workspace = typeof payload.cwd === 'string' ? payload.cwd : '';
    const parentThreadId = typeof payload.parent_thread_id === 'string' ? payload.parent_thread_id : '';
    const modelProvider = typeof payload.model_provider === 'string' ? payload.model_provider : '';
    const contextWindow = Number.isFinite(payload.context_window) ? payload.context_window : null;
    const explicitModel = typeof payload.model === 'string' ? payload.model.trim() : '';

    if (explicitModel) this.model = explicitModel;
    if (workspace) this.workspace = workspace;
    if (parentThreadId) this.parentThreadId = parentThreadId;
    this.meta = { id, parentThreadId, modelProvider, contextWindow };
    this.started = true;

    const model = explicitModel || this.model || modelProvider || '';
    out.push(this.base(step, 'session.start', { workspace, model }));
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
        out.push(this.base(step, 'session.phase', { phase: 'running' }));
        break;
      case 'task_complete': {
        out.push(this.base(step, 'session.phase', { phase: 'idle' }));
        const outcome = safeText(payload.last_agent_message, 260);
        if (outcome) out.push(this.base(step, 'session.summary', { lastOutcome: outcome }));
        break;
      }
      case 'turn_aborted':
        out.push(this.base(step, 'session.phase', { phase: 'idle' }));
        break;
      case 'token_count':
        this.handleTokenCount(step, payload, out);
        break;
      default:
        break;
    }
  }

  handleTokenCount(step, payload, out) {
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

    this.pendingCalls.set(callId, {
      id: callId,
      name,
      startedAtMs: Number.isFinite(tsMs) ? tsMs : null,
    });
    this.pendingOrder.push(callId);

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

    out.push(
      this.base(step, 'tool.end', {
        id: callId,
        ok: !outputLooksFailed(payload.output),
        ms,
      }),
    );
  }
}
