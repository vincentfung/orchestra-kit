#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// hook-stop-capture.mjs - Antigravity Stop hook that records a concise, redacted
// session proposal into ~/.agents/memory/inbox/YYYY-MM-DD/antigravity-notes.md.
// Always fails open and outputs {}.

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  resolveStoreDir,
  loadHooksConfig,
  proposeMemory,
} from './team-memory.mjs';
import { loadSyncConfig, triggerBackgroundSync } from './memory-sync.mjs';
import {
  computeEpisodeHash,
  computeSessionContentHash,
  hasSavedEpisodeHash,
} from '../../../lib/dispatch-hub/session-window.mjs';

// Hard minimum shared by every script in these skills. Recommended: 24.
export const MIN_NODE_MAJOR = 22;

function summarizeTranscript(transcriptPath) {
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
    if (obj?.type === 'PLANNER_RESPONSE') {
      if (Array.isArray(obj.tool_calls)) toolCalls += obj.tool_calls.length;
      if (typeof obj.content === 'string' && obj.content.trim()) {
        finalText = obj.content.trim();
      }
    }
  }
  return { toolCalls, finalText };
}

export function runStopCapture(stdinText = '', env = process.env) {
  try {
    if (Number(process.versions.node.split('.')[0]) < MIN_NODE_MAJOR) return {};
    if (!stdinText.trim()) return {};
    const payload = JSON.parse(stdinText);
    const { config } = loadHooksConfig(env);
    if (!config.stopCapture) return {};
    if (payload.terminationReason !== 'NO_TOOL_CALL' || payload.fullyIdle === false || payload.continuationActive) {
      return {};
    }

    const { toolCalls, finalText } = summarizeTranscript(payload.transcriptPath);
    if (toolCalls < config.minToolSteps) return {};

    const storeDir = resolveStoreDir(null, env);
    if (config.autoInit !== true && !fs.existsSync(storeDir)) return {};

    const project = payload.cwd ? path.basename(payload.cwd) : 'unknown';
    const userSnippet = String(payload.lastUserInput || '').replace(/\s+/g, ' ').slice(0, 140);
    const summarySnippet = finalText.replace(/\s+/g, ' ').slice(0, 200);
    const convShort = String(payload.conversationId || '').slice(0, 8) || 'session';
    const turnHash = computeEpisodeHash({
      host: 'antigravity',
      sessionId: payload.conversationId || convShort,
      project,
      situation: userSnippet,
      outcome: summarySnippet,
      turnRange: [0, toolCalls],
    });
    const sessionHash = computeSessionContentHash({
      host: 'antigravity',
      sessionId: payload.conversationId || convShort,
      project,
      situation: userSnippet,
      outcome: summarySnippet,
    });
    // Option A convergence: avoid writing duplicate inbox/ note when Hub session-window already extracted this hash.
    const alreadyInEpisodes = hasSavedEpisodeHash(sessionHash, { env }) || hasSavedEpisodeHash(turnHash, { env });
    if (!alreadyInEpisodes) {
      const note = [
        `project: ${project} | conv: ${convShort} | toolSteps: ${toolCalls}`,
        userSnippet ? `ask: ${userSnippet}` : null,
        summarySnippet ? `outcome: ${summarySnippet}` : null,
      ].filter(Boolean).join('\n');

      proposeMemory(storeDir, {
        agent: 'antigravity',
        role: 'director',
        task: convShort,
        note,
        sessionId: payload.conversationId || '',
        env,
      });
    }
    const syncCfg = loadSyncConfig(env).config;
    triggerBackgroundSync('push', { env, debounceSec: syncCfg.debounceSec ?? 30 });

    if (
      config.autoPromote?.enabled &&
      config.autoPromote?.onStopMilestone &&
      config.autoPromote?.mode !== 'off' &&
      env.ORCHESTRA_KIT_NO_AUTO_PROMOTE !== '1'
    ) {
      try {
        const promoter = path.join(path.dirname(fileURLToPath(import.meta.url)), 'auto-promote.mjs');
        const child = spawn(process.execPath, [promoter, 'run', '--session', convShort, '--trigger', 'stop'], {
          env,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.unref?.();
      } catch {
        // never block Stop on background auto-promote launch failure
      }
    }
  } catch {
    // Always fail open so Stop never blocks the agent loop
  }
  return {};
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  let buf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (c) => { buf += c; });
  process.stdin.on('end', () => {
    const out = runStopCapture(buf, process.env);
    process.stdout.write(`${JSON.stringify(out)}\n`);
  });
  process.stdin.on('error', () => {
    process.stdout.write('{}\n');
  });
}
