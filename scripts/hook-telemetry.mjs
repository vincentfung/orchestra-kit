#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Optional hook that records tool activity for hosts without a readable
// conversation transcript. Reads the hook payload from stdin and appends
// normalized events to the dispatch store. Always prints {} and exits 0 so it
// can never block the agent.
//
// Enable it by setting "enabled": true on "team-dispatch-telemetry" in
// hooks.json. Do not enable it together with the Antigravity transcript
// adapter for the same conversation, or tool calls will be counted twice.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { emitEvent } from '../lib/dispatch-hub/store.mjs';
import { sanitizeId, summarizeToolCall } from '../lib/dispatch-hub/schema.mjs';

export function translateHookPayload(eventName, payload, { now = new Date() } = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  const session = sanitizeId(p.conversationId || p.session_id, '');
  const ts = now.toISOString();
  const base = { ts, ...(session ? { session } : {}), host: p.conversationId ? 'antigravity' : 'agent' };
  const name = String(eventName || p.hookEventName || p.hook_event_name || '');

  if (name === 'PostToolUse') {
    const call = p.toolCall || { name: p.tool_name, args: p.tool_input, id: p.tool_use_id };
    if (!call?.name) return [];
    const id = sanitizeId(call.id, '') || `h${p.stepIdx ?? now.getTime()}`;
    const failed = Boolean(p.error)
      || p.isError === true
      || p.is_error === true
      || p.tool_response?.is_error === true
      || p.tool_response?.isError === true
      || p.result?.is_error === true
      || p.result?.isError === true
      || p.ok === false
      || p.status === 'error';
    return [
      { ...base, kind: 'tool.start', id, name: call.name, summary: summarizeToolCall(call.name, call.args) },
      { ...base, kind: 'tool.end', id, ok: !failed },
    ];
  }
  if (name === 'PostInvocation') return [{ ...base, kind: 'session.phase', phase: 'running' }];
  if (name === 'Stop') return [{ ...base, kind: 'session.phase', phase: 'idle' }];
  return [];
}

async function readStdin(limit = 1024 * 1024) {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    size += chunk.length;
    if (size > limit) break;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    const raw = await readStdin();
    const payload = raw.trim() ? JSON.parse(raw) : {};
    for (const ev of translateHookPayload(process.argv[2], payload)) emitEvent(ev);
  } catch {
    // fail open: telemetry must never affect the agent
  }
  process.stdout.write('{}\n');
}
