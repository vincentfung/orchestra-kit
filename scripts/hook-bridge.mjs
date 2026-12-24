#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Unified multi-host hook CLI entrypoint.
// Usage:
//   node scripts/hook-bridge.mjs --host <auto|antigravity|codex|zcode|dsh> --event <session-start|post-tool|post-invocation|stop>
//   node scripts/hook-bridge.mjs PostToolUse
// Always fails open: prints {} (or hook output on SessionStart) and exits 0.

import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { handleHookEvent } from '../lib/adapters/hook-bridge.mjs';

export function parseBridgeArgs(argv = []) {
  let host = 'auto';
  let event = '';
  let ensurePanel = false;
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = String(argv[i] ?? '');
    if (a === '--host' && i + 1 < argv.length) {
      host = String(argv[++i]);
    } else if (a.startsWith('--host=')) {
      host = a.slice('--host='.length);
    } else if (a === '--event' && i + 1 < argv.length) {
      event = String(argv[++i]);
    } else if (a.startsWith('--event=')) {
      event = a.slice('--event='.length);
    } else if (a === '--ensure-panel') {
      ensurePanel = true;
    } else if (!a.startsWith('-')) {
      positional.push(a);
    }
  }
  if (!event && positional.length > 0) event = positional[0];
  return { host, event, ensurePanel };
}

async function readStdin(limit = 1024 * 1024) {
  if (process.stdin.isTTY) return '';
  const chunks = [];
  let size = 0;
  for await (const chunk of process.stdin) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    size += buf.length;
    if (size > limit) break;
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8');
}

export async function main(argv = process.argv.slice(2), { stdinText = null, env = process.env } = {}) {
  try {
    const { host, event, ensurePanel } = parseBridgeArgs(argv);
    const raw = stdinText !== null ? stdinText : await readStdin();
    const out = handleHookEvent({ host, event, stdinText: raw, env, ensurePanel });
    return out && typeof out === 'object' ? out : {};
  } catch {
    return {};
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  let out = {};
  try {
    out = await main(process.argv.slice(2));
  } catch {
    out = {};
  }
  process.stdout.write(`${JSON.stringify(out)}\n`);
  process.exitCode = 0;
}
