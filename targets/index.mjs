// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Target registry, resolver, and unified build/verify dispatcher.

import path from 'node:path';
import { buildAntigravity, verifyAntigravity } from './antigravity.mjs';
import { buildCodex, verifyCodex } from './codex.mjs';
import { buildDsh, verifyDsh } from './dsh.mjs';
import { buildZcode, verifyZcode } from './zcode.mjs';

export const TARGET_NAMES = ['antigravity', 'codex', 'zcode', 'dsh'];

const TARGET_ALIASES = {
  antigravity: 'antigravity',
  agy: 'antigravity',
  codex: 'codex',
  zcode: 'zcode',
  dsh: 'dsh',
  'deepseek-harness': 'dsh',
  deepseek_harness: 'dsh',
  deepseek: 'dsh',
};

const TARGET_IMPL = {
  antigravity: { build: buildAntigravity, verify: verifyAntigravity },
  codex: { build: buildCodex, verify: verifyCodex },
  zcode: { build: buildZcode, verify: verifyZcode },
  dsh: { build: buildDsh, verify: verifyDsh },
};

function normalizeTarget(raw) {
  const key = String(raw ?? '').trim().toLowerCase();
  const resolved = TARGET_ALIASES[key];
  if (!resolved) {
    throw new Error(`Unknown target: ${raw}. Expected one of: ${TARGET_NAMES.join(', ')}, all`);
  }
  return resolved;
}

export function resolveTargets(arg) {
  if (arg === undefined || arg === null || String(arg).trim() === '') {
    return ['antigravity'];
  }
  const rawList = Array.isArray(arg)
    ? arg.flatMap((v) => String(v).split(','))
    : String(arg).split(',');

  const out = [];
  const seen = new Set();
  for (const item of rawList) {
    const trimmed = item.trim().toLowerCase();
    if (!trimmed) continue;
    if (trimmed === 'all') {
      for (const name of TARGET_NAMES) {
        if (!seen.has(name)) {
          seen.add(name);
          out.push(name);
        }
      }
      continue;
    }
    const canonical = normalizeTarget(trimmed);
    if (!seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }

  if (out.length === 0) {
    return ['antigravity'];
  }
  return out;
}

export function defaultTargetOut(root, target) {
  const canonical = normalizeTarget(target);
  return path.join(
    root,
    'dist',
    canonical,
    canonical === 'dsh' ? 'dsh-plugin-orchestra-kit' : 'orchestra-kit',
  );
}

export function verifyTarget(target, out) {
  const canonical = normalizeTarget(target);
  return TARGET_IMPL[canonical].verify(out);
}

export function buildTarget({ root, target, out } = {}) {
  const canonical = normalizeTarget(target);
  const resolvedRoot = path.resolve(root);
  const outDir = out ? path.resolve(out) : defaultTargetOut(resolvedRoot, canonical);
  TARGET_IMPL[canonical].build({ root: resolvedRoot, out: outDir });
  const errors = verifyTarget(canonical, outDir);
  if (errors.length > 0) {
    throw new Error(`${canonical} bundle verification failed:\n${errors.join('\n')}`);
  }
  return { target: canonical, out: outDir, ok: true };
}
