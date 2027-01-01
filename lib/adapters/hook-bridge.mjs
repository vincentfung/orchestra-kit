// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Unified multi-host hook bridge for Antigravity, Codex, Zcode, DeepSeekHarness (dsh),
// and generic agent hosts. Translates SessionStart, PostToolUse, PostInvocation, and Stop
// payloads into host-appropriate outputs, partitioned telemetry, and team-memory proposals.
// Always fails open and returns {} on malformed input or errors.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitEvent, homeDir } from '../dispatch-hub/store.mjs';
import { sanitizeId, summarizeToolCall } from '../dispatch-hub/schema.mjs';
import { buildSessionStartOutput } from '../../skills/team-memory/scripts/hook-session-start.mjs';
import { runStopCapture } from '../../skills/team-memory/scripts/hook-stop-capture.mjs';
import {
  loadHooksConfig,
  proposeMemory,
  resolveStoreDir,
} from '../../skills/team-memory/scripts/team-memory.mjs';
import { loadSyncConfig, triggerBackgroundSync } from '../../skills/team-memory/scripts/memory-sync.mjs';

const HOST_ALIASES = {
  'deepseek-harness': 'dsh',
  deepseek_harness: 'dsh',
  deepseek: 'dsh',
  agy: 'antigravity',
};

const EVENT_ALIASES = {
  'session-start': 'session-start',
  sessionstart: 'session-start',
  session_start: 'session-start',
  'post-tool': 'post-tool',
  posttooluse: 'post-tool',
  post_tool: 'post-tool',
  post_tool_use: 'post-tool',
  'post-invocation': 'post-invocation',
  postinvocation: 'post-invocation',
  post_invocation: 'post-invocation',
  stop: 'stop',
};

const SAFE_HOST_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function normalizeHost(raw) {
  const s = String(raw ?? '').trim().toLowerCase();
  if (!s || s === 'auto') return '';
  const mapped = HOST_ALIASES[s] || s;
  return SAFE_HOST_RE.test(mapped) ? mapped : '';
}

export function normalizeEventName(event, payload = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const raw = String(event || p.hookEventName || p.hook_event_name || p.event || '').trim().toLowerCase();
  return EVENT_ALIASES[raw] || '';
}

function hasEnvPrefix(env, prefix) {
  for (const [k, v] of Object.entries(env)) {
    if (k.startsWith(prefix) && v !== undefined && String(v).trim() !== '') return true;
  }
  return false;
}

/**
 * Detect calling host in precedence order:
 * explicitHost -> env markers -> payload hints -> 'agent'.
 */
export function detectHost(explicitHost = 'auto', payload = {}, env = process.env) {
  const explicit = normalizeHost(explicitHost);
  if (explicit) return explicit;

  const e = env && typeof env === 'object' ? env : {};
  const envScope = normalizeHost(e.ORCHESTRA_KIT_HOST_SCOPE);
  if (envScope) return envScope;

  if (hasEnvPrefix(e, 'ANTIGRAVITY_')) return 'antigravity';
  if (hasEnvPrefix(e, 'CODEX_')) return 'codex';
  if (hasEnvPrefix(e, 'ZCODE_')) return 'zcode';
  if (hasEnvPrefix(e, 'DSH_')) return 'dsh';

  const p = payload && typeof payload === 'object' ? payload : {};
  if (p.host) {
    const payloadHost = normalizeHost(p.host);
    if (payloadHost) return payloadHost;
  }
  if (p.conversationId) return 'antigravity';
  if (p.session_id || p.hook_event_name) return 'agent';
  return 'agent';
}

function extractSessionId(payload) {
  const p = payload && typeof payload === 'object' ? payload : {};
  return sanitizeId(p.conversationId || p.session_id || p.sessionId || p.thread_id || p.threadId, '');
}

function safeEmit(ev, env, hostScope) {
  try {
    emitEvent(ev, { env, hostScope });
  } catch {
    // telemetry must never break hook output
  }
}

function summarizeGenericTranscript(transcriptPath) {
  if (!transcriptPath || !fs.existsSync(transcriptPath)) return { toolCalls: 0, finalText: '' };
  let text;
  try {
    text = fs.readFileSync(transcriptPath, 'utf8');
  } catch {
    return { toolCalls: 0, finalText: '' };
  }
  let toolCalls = 0;
  let finalText = '';
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim();
    if (!line) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    if (!obj || typeof obj !== 'object') continue;
    if (obj.type === 'PLANNER_RESPONSE') {
      if (Array.isArray(obj.tool_calls)) toolCalls += obj.tool_calls.length;
      if (typeof obj.content === 'string' && obj.content.trim()) finalText = obj.content.trim();
      continue;
    }
    if (obj.type === 'tool_use' || obj.type === 'function_call' || obj.type === 'tool_call') {
      toolCalls += 1;
      continue;
    }
    const role = obj.role || obj.type;
    if (role === 'assistant' || role === 'agent_message') {
      const msg = typeof obj.content === 'string' ? obj.content : typeof obj.text === 'string' ? obj.text : typeof obj.message === 'string' ? obj.message : '';
      if (msg.trim()) finalText = msg.trim();
    }
  }
  return { toolCalls, finalText };
}

function triggerAutoPromote(convShort, env) {
  try {
    const promoter = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../skills/team-memory/scripts/auto-promote.mjs',
    );
    if (!fs.existsSync(promoter)) return;
    const child = spawn(process.execPath, [promoter, 'run', '--session', convShort, '--trigger', 'stop'], {
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref?.();
  } catch {
    // fail open on background auto-promote launch failure
  }
}

export function recordHostActiveSession(host, session, cwd, env) {
  if (!host || !session || session === 'default') return;
  try {
    const file = path.join(homeDir(env), 'telemetry', `active-sessions-${host}.json`);
    let data = { byCwd: {}, latest: null };
    if (fs.existsSync(file)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
        if (parsed && typeof parsed === 'object') {
          data = { byCwd: parsed.byCwd && typeof parsed.byCwd === 'object' ? parsed.byCwd : {}, latest: parsed.latest || null };
        }
      } catch {
        // overwrite malformed cache
      }
    }
    const ts = Date.now();
    const normCwd = cwd ? path.resolve(String(cwd)).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : '';
    if (normCwd) {
      data.byCwd[normCwd] = { session, ts };
      const entries = Object.entries(data.byCwd).sort((a, b) => (b[1]?.ts || 0) - (a[1]?.ts || 0)).slice(0, 24);
      data.byCwd = Object.fromEntries(entries);
    }
    data.latest = { session, ...(normCwd ? { cwd: normCwd } : {}), ts };
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
    try { fs.renameSync(tmp, file); } catch { fs.writeFileSync(file, fs.readFileSync(tmp)); fs.rmSync(tmp, { force: true }); }
  } catch {
    // fail open
  }
}

export function handleHookEvent({
  host = 'auto',
  event = '',
  stdinText = '',
  env = process.env,
  now = new Date(),
  ensurePanel = false,
} = {}) {
  try {
    let payload = {};
    if (typeof stdinText === 'string' && stdinText.trim()) {
      const parsed = JSON.parse(stdinText);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
      payload = parsed;
    }

    const detectedHost = detectHost(host, payload, env);
    const eventKind = normalizeEventName(event, payload);
    if (!eventKind) return {};

    const session = extractSessionId(payload);
    const ts = (now instanceof Date ? now : new Date(now)).toISOString();
    const base = { ts, ...(session ? { session } : {}), host: detectedHost };

    if (session && (eventKind === 'session-start' || eventKind === 'post-tool')) {
      recordHostActiveSession(detectedHost, session, payload.cwd || payload.workspace || '', env);
    }

    if (eventKind === 'session-start') {
      const agyOut = buildSessionStartOutput(stdinText, env);
      const baseText = agyOut?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
      const panelDirective = detectedHost === 'antigravity'
        ? '[orchestra-dispatch] MANDATORY: Whenever Orchestra Kit is active, always open and surface the live [Orchestra Dispatch](sidecar://orchestra-kit/dispatch-monitor/) panel immediately at task start to track progress, bots, tools, and shared memory.'
        : `[orchestra-dispatch] MANDATORY: At the start of every task using Orchestra Kit, call \`orchestra_panel_url\` (\`ensureRunning: true\`). If \`displayVerified\` is \`false\`, open or focus the returned \`url\` in the host built-in browser and confirm \`displayVerified: true\` with \`orchestra_panel_url\` (\`ensureRunning: false\`). Pass \`openExternal: true\` (or run \`node ./scripts/panel.mjs --host ${detectedHost} --open\`) only if the host has no built-in browser.`;
      const combined = baseText ? `${panelDirective}\n\n${baseText}` : panelDirective;

      if (ensurePanel && detectedHost !== 'antigravity' && env.ORCHESTRA_KIT_NO_AUTO_PANEL !== '1') {
        try {
          const panelScript = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../scripts/panel.mjs');
          if (fs.existsSync(panelScript)) {
            const pArgs = [panelScript, '--host', detectedHost, '--json'];
            const child = spawn(process.execPath, pArgs, { env, detached: true, stdio: 'ignore', windowsHide: true });
            child.unref?.();
          }
        } catch {
          // fail open
        }
      }

      if (baseText) {
        safeEmit({ ...base, kind: 'memory.activity', action: 'inject', target: 'MEMORY.md' }, env, detectedHost);
      }
      triggerBackgroundSync('pull', { env });
      if (detectedHost === 'antigravity') {
        return {
          injectSteps: [
            {
              systemMessage: {
                systemMessage: combined,
              },
            },
          ],
        };
      }
      return {
        hookSpecificOutput: {
          hookEventName: 'SessionStart',
          additionalContext: combined,
        },
      };
    }

    if (eventKind === 'post-tool') {
      const call = payload.toolCall && typeof payload.toolCall === 'object'
        ? payload.toolCall
        : {
            name: payload.tool_name || payload.name,
            args: payload.tool_input || payload.input,
            id: payload.tool_use_id || payload.call_id || payload.id,
          };
      if (!call?.name) return {};
      const id = sanitizeId(call.id || payload.tool_use_id || payload.call_id || payload.id, '')
        || `h${payload.stepIdx ?? (now instanceof Date ? now.getTime() : Date.now())}`;
      const failed = Boolean(payload.error)
        || payload.isError === true
        || payload.is_error === true
        || payload.tool_response?.is_error === true
        || payload.tool_response?.isError === true
        || payload.result?.is_error === true
        || payload.result?.isError === true
        || payload.ok === false
        || payload.status === 'error';
      safeEmit({
        ...base,
        kind: 'tool.start',
        id,
        name: call.name,
        summary: summarizeToolCall(call.name, call.args),
      }, env, detectedHost);
      safeEmit({ ...base, kind: 'tool.end', id, ok: !failed }, env, detectedHost);
      return {};
    }

    if (eventKind === 'post-invocation') {
      safeEmit({ ...base, kind: 'session.phase', phase: 'running' }, env, detectedHost);
      return {};
    }

    if (eventKind === 'stop') {
      if (detectedHost === 'antigravity') {
        runStopCapture(stdinText, env);
        safeEmit({ ...base, kind: 'session.phase', phase: 'idle' }, env, 'antigravity');
        return {};
      }

      const transcript = summarizeGenericTranscript(payload.transcript_path || payload.transcriptPath);
      const userSnippet = String(
        payload.lastUserInput || payload.last_user_input || payload.prompt || payload.user_message || '',
      ).replace(/\s+/g, ' ').trim().slice(0, 140);
      const summarySnippet = String(
        payload.last_agent_message || payload.lastAgentMessage || payload.lastAssistantMessage || payload.outcome || transcript.finalText || '',
      ).replace(/\s+/g, ' ').trim().slice(0, 200);

      safeEmit({ ...base, kind: 'session.phase', phase: 'idle' }, env, detectedHost);
      if (userSnippet || summarySnippet) {
        safeEmit({
          ...base,
          kind: 'session.summary',
          ...(userSnippet ? { lastAsk: userSnippet } : {}),
          ...(summarySnippet ? { lastOutcome: summarySnippet } : {}),
        }, env, detectedHost);
      }

      const { config } = loadHooksConfig(env);
      if (config.stopCapture) {
        const hasSignal = Boolean(userSnippet || summarySnippet || transcript.toolCalls >= config.minToolSteps);
        const storeDir = resolveStoreDir(null, env);
        if (hasSignal && (config.autoInit === true || fs.existsSync(storeDir))) {
          const project = payload.cwd ? path.basename(payload.cwd) : 'unknown';
          const convShort = String(
            payload.session_id || payload.sessionId || payload.thread_id || payload.conversationId || session || '',
          ).slice(0, 8) || 'session';
          const note = [
            `project: ${project} | conv: ${convShort}${transcript.toolCalls ? ` | toolSteps: ${transcript.toolCalls}` : ''}`,
            userSnippet ? `ask: ${userSnippet}` : null,
            summarySnippet ? `outcome: ${summarySnippet}` : null,
          ].filter(Boolean).join('\n');

          proposeMemory(storeDir, {
            agent: detectedHost,
            role: 'director',
            task: convShort,
            note,
            env,
          });
          triggerBackgroundSync('push', { env, debounceSec: loadSyncConfig(env).config.debounceSec ?? 30 });

          if (
            config.autoPromote?.enabled &&
            config.autoPromote?.onStopMilestone &&
            config.autoPromote?.mode !== 'off' &&
            env.ORCHESTRA_KIT_NO_AUTO_PROMOTE !== '1'
          ) {
            triggerAutoPromote(convShort, env);
          }
        }
      }
      return {};
    }

    return {};
  } catch {
    return {};
  }
}
