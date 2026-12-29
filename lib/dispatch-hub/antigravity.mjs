// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Antigravity adapter: turns conversation transcript steps into dispatch events.
//
// Transcript lines are JSON objects with step_index, type, created_at and, for
// PLANNER_RESPONSE steps, tool_calls and token counts. Tool results are the
// GENERIC steps that follow, in call order. Subagent completion is detected
// from "sender=<conversation id>" markers in later steps. This is best-effort
// parsing of a host file format and degrades quietly when fields are missing.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { safeText, summarizeToolCall, unwrapArg, unwrapArgs } from './schema.mjs';

const UUID = '[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}';
const SENDER_RE = new RegExp(`sender=(${UUID})(?![/\\w-])`, 'g');
const FIRST_UUID_RE = new RegExp(UUID);
const QUIET_TOOLS = new Set(['update_steps', 'update_focus']);
const PLAN_STATUS = {
  done: 'done',
  complete: 'done',
  completed: 'done',
  in_progress: 'running',
  running: 'running',
  pending: 'pending',
  skipped: 'skipped',
  failed: 'failed',
};

export function appDataDir(env = process.env, home = os.homedir()) {
  return env.ANTIGRAVITY_APP_DATA_DIR || path.join(home, '.gemini', 'antigravity');
}

export function transcriptPath(appDir, conversationId) {
  const id = String(conversationId ?? '');
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) return '';
  return path.join(appDir, 'brain', id, '.system_generated', 'logs', 'transcript.jsonl');
}

/** Most recently written transcripts first. */
export function listTranscripts(appDir, { limit = 12 } = {}) {
  const brain = path.join(appDir, 'brain');
  let names;
  try {
    names = fs.readdirSync(brain);
  } catch {
    return [];
  }
  const found = [];
  for (const id of names) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(id)) continue;
    const file = transcriptPath(appDir, id);
    if (!file) continue;
    try {
      const st = fs.statSync(file);
      found.push({ id, file, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // no transcript for this conversation
    }
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, limit);
}

function cleanTitle(content) {
  const m = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(String(content || ''));
  return safeText(m ? m[1] : content, 140);
}

function looksFailed(text) {
  const head = String(text || '').slice(0, 4000);
  return (
    /\b(?:exited with code|exit code)[:\s]+[1-9]\d*/i.test(head) ||
    /^\s*(?:error|failed)\b/im.test(head) ||
    /"isError"\s*:\s*true/.test(head) ||
    /\bAccess is denied\b/i.test(head)
  );
}

function skillFromPath(p) {
  const m = /[\\/]([^\\/]+)[\\/]SKILL\.md$/i.exec(String(p || ''));
  return m ? m[1] : '';
}

function memoryRelFromPath(p) {
  const m = /[\\/]\.agents[\\/]memory[\\/](.+\.md)$/i.exec(String(p || ''));
  return m ? m[1].replace(/\\/g, '/') : '';
}

export class StepTranslator {
  constructor({ sessionId, host = 'antigravity' }) {
    this.sessionId = sessionId;
    this.host = host;
    this.pending = [];
    this.convToBot = new Map();
    this.started = false;
    this.memoryInjected = false;
    this.planMode = false;
    this.sawPlanProtocol = false;
  }

  reset() {
    this.pending = [];
    this.convToBot.clear();
    this.started = false;
    this.memoryInjected = false;
    this.planMode = false;
    this.sawPlanProtocol = false;
  }

  base(step, kind, extra) {
    return { v: 1, ts: step.created_at || new Date().toISOString(), session: this.sessionId, host: this.host, kind, ...extra };
  }

  translate(step) {
    if (!step || typeof step !== 'object') return [];
    const out = [];
    const content = typeof step.content === 'string' ? step.content : '';
    this.scanSenders(step, content, out);

    if (!this.memoryInjected && content.includes('[team-memory]')) {
      this.memoryInjected = true;
      out.push(this.base(step, 'memory.activity', { action: 'inject', target: 'MEMORY.md', detail: 'SessionStart hook' }));
    }

    if (step.type === 'USER_INPUT') {
      const title = cleanTitle(content);
      if (!this.started) {
        this.started = true;
        out.push(this.base(step, 'session.start', { title }));
      }
      const isExplicitUser = step.source === 'USER_EXPLICIT' || content.includes('<USER_REQUEST>');
      if (title && isExplicitUser) {
        out.push(this.base(step, 'session.summary', { lastAsk: title }));
      }
      if (this.sawPlanProtocol && isExplicitUser) this.planMode = true;
      out.push(this.base(step, 'session.phase', { phase: 'running' }));
    } else if (step.type === 'PLANNER_RESPONSE') {
      if (content.trim()) {
        out.push(this.base(step, 'session.summary', { lastOutcome: content }));
      }
      this.planner(step, out);
    } else if (step.type === 'CHECKPOINT') {
      out.push(this.base(step, 'context.event', { action: 'compact', source: 'checkpoint' }));
    } else if (step.type === 'GENERIC') {
      this.result(step, content, out);
    }
    return out;
  }

  scanSenders(step, content, out) {
    if (!content || this.convToBot.size === 0 || !content.includes('sender=')) return;
    SENDER_RE.lastIndex = 0;
    let m;
    while ((m = SENDER_RE.exec(content))) {
      const botId = this.convToBot.get(m[1].toLowerCase());
      if (botId) {
        this.convToBot.delete(m[1].toLowerCase());
        out.push(this.base(step, 'bot.end', { id: botId, ok: !/\bblocked\b/i.test(content.slice(m.index, m.index + 400)) }));
      }
    }
  }

  planner(step, out) {
    const calls = Array.isArray(step.tool_calls) ? step.tool_calls : [];
    const hasExitPlan = calls.some((c) => c?.name === 'exit_plan_mode');
    const hasEnterPlan = calls.some((c) => c?.name === 'enter_plan_mode');
    if (hasExitPlan || hasEnterPlan) this.sawPlanProtocol = true;
    let stepExecMode = '';
    if (hasExitPlan) stepExecMode = 'plan';
    else if (hasEnterPlan) stepExecMode = 'exec';
    else if (this.sawPlanProtocol) stepExecMode = this.planMode ? 'plan' : 'exec';

    if (step.model || step.input_tokens || step.output_tokens) {
      out.push(
        this.base(step, 'usage', {
          model: step.model || '',
          input: step.input_tokens || 0,
          cacheRead: step.cache_read_tokens || 0,
          output: step.output_tokens || 0,
          ...(stepExecMode ? { execMode: stepExecMode } : {}),
        }),
      );
    }
    if (hasExitPlan) this.planMode = false;
    else if (hasEnterPlan) this.planMode = true;
    out.push(this.base(step, 'session.phase', { phase: calls.length ? 'running' : 'idle' }));
    calls.forEach((call, i) => {
      const name = String(call?.name || 'tool');
      const id = `s${step.step_index}-${i}`;
      const args = unwrapArgs(call?.args);
      this.pending.push({ id, name });
      out.push(
        this.base(step, 'tool.start', {
          id,
          name,
          summary: summarizeToolCall(name, call?.args),
          quiet: QUIET_TOOLS.has(name),
        }),
      );
      this.special(step, id, name, args, out);
    });
  }

  special(step, id, name, args, out) {
    if (name === 'update_steps') {
      let items = args.steps;
      if (typeof items === 'string') items = unwrapArg(items);
      if (Array.isArray(items)) {
        out.push(
          this.base(step, 'plan.update', {
            items: items.map((it) => ({
              title: it?.title,
              status: PLAN_STATUS[String(it?.status || '').toLowerCase()] || 'pending',
            })),
          }),
        );
      }
    } else if (name === 'update_focus') {
      if (typeof args.focus === 'string') out.push(this.base(step, 'plan.focus', { text: args.focus }));
    } else if (name === 'invoke_subagent') {
      out.push(
        this.base(step, 'bot.start', {
          id,
          role: args.Role || args.TypeName || 'subagent',
          type: args.TypeName || '',
          tier: args.Model || 'inherit',
          task: args.Prompt || '',
        }),
      );
    } else if (name === 'run_workflow') {
      out.push(this.base(step, 'bot.start', { id, role: 'workflow', type: 'workflow', task: args.Description || '' }));
    } else if (name === 'read_file') {
      const skill = skillFromPath(args.Path);
      if (skill) out.push(this.base(step, 'skill.assign', { skill }));
      const memRel = memoryRelFromPath(args.Path);
      if (memRel) out.push(this.base(step, 'memory.activity', { action: 'read', target: memRel }));
    } else if (name === 'run_command') {
      const cmdMatch = /team-memory\.mjs\s+([a-z-]+)/i.exec(String(args.CommandLine || ''));
      if (cmdMatch) {
        out.push(this.base(step, 'memory.activity', { action: 'cmd', target: cmdMatch[1].toLowerCase(), detail: summarizeToolCall(name, args) }));
      }
    }
  }

  result(step, content, out) {
    const call = this.pending.shift();
    if (!call) return;
    out.push(this.base(step, 'tool.end', { id: call.id, ok: !looksFailed(content) }));
    if (call.name === 'invoke_subagent') {
      const m = FIRST_UUID_RE.exec(content);
      if (m) {
        const childSession = m[0].toLowerCase();
        this.convToBot.set(childSession, call.id);
        out.push(this.base(step, 'bot.link', { id: call.id, childSession }));
      }
    }
  }
}
