// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Host-scoped append-only local usage ledger for today / 7-day cumulative summaries.

import fs from 'node:fs';
import path from 'node:path';
import { estimateCostUsd } from './pricing.mjs';
import { sanitizeId } from './schema.mjs';

const DAY_MS = 86_400_000;
const PRUNE_INTERVAL_MS = 3_600_000;

export function ledgerPath(home, hostScope = 'antigravity') {
  const safeHost = sanitizeId(String(hostScope || 'default').toLowerCase(), 'default');
  return path.join(home, 'telemetry', 'usage-ledger', `${safeHost}.ndjson`);
}

function localMidnightMs(ts) {
  const d = new Date(ts);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
}

export function createUsageLedger({
  home,
  hostScope = 'antigravity',
  now = () => Date.now(),
  retentionDays = 14,
} = {}) {
  const safeHost = sanitizeId(String(hostScope || 'default').toLowerCase(), 'default');
  const file = home ? ledgerPath(home, safeHost) : '';
  const retentionMs = Math.max(1, Number(retentionDays) || 14) * DAY_MS;

  let loaded = false;
  let lastPruneAt = 0;
  let entries = [];
  const seen = new Set();

  function parseEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const session = sanitizeId(raw.session, '');
    const seq = Number(raw.seq);
    const tsMs = typeof raw.ts === 'number' ? raw.ts : Date.parse(raw.ts);
    const input = Math.max(0, Number(raw.input) || 0);
    const cacheRead = Math.max(0, Number(raw.cacheRead) || 0);
    const output = Math.max(0, Number(raw.output) || 0);
    if (!session || !Number.isFinite(seq) || seq <= 0 || !Number.isFinite(tsMs)) return null;
    if (input === 0 && cacheRead === 0 && output === 0) return null;
    return {
      ts: new Date(tsMs).toISOString(),
      tsMs,
      session,
      seq: Math.round(seq),
      model: String(raw.model || '').slice(0, 80),
      input,
      cacheRead,
      output,
    };
  }

  function rewriteFile() {
    if (!file) return;
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
      const content = entries
        .map((e) => JSON.stringify({
          ts: e.ts,
          session: e.session,
          seq: e.seq,
          model: e.model,
          input: e.input,
          cacheRead: e.cacheRead,
          output: e.output,
        }))
        .join('\n');
      fs.writeFileSync(tmp, content ? `${content}\n` : '', 'utf8');
      fs.renameSync(tmp, file);
    } catch {
      // ignore disk errors in read-only or restricted environments
    }
  }

  function pruneIfNeeded(currentNow, force = false) {
    if (!force && currentNow - lastPruneAt < PRUNE_INTERVAL_MS) return;
    lastPruneAt = currentNow;
    const cutoff = currentNow - retentionMs;
    const kept = [];
    let dropped = false;
    for (const e of entries) {
      if (e.tsMs >= cutoff) kept.push(e);
      else dropped = true;
    }
    if (dropped) {
      entries = kept;
      seen.clear();
      for (const e of entries) seen.add(`${e.session}:${e.seq}`);
      rewriteFile();
    }
  }

  function ensureLoaded() {
    if (loaded) return;
    loaded = true;
    entries = [];
    seen.clear();
    if (!file) return;
    let text = '';
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch {
      lastPruneAt = now();
      return;
    }
    for (const line of text.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      let raw;
      try {
        raw = JSON.parse(trimmed);
      } catch {
        continue;
      }
      const entry = parseEntry(raw);
      if (!entry) continue;
      const key = `${entry.session}:${entry.seq}`;
      if (seen.has(key)) continue;
      seen.add(key);
      entries.push(entry);
    }
    pruneIfNeeded(now(), true);
  }

  function record({ session, seq, ts, model = '', input = 0, cacheRead = 0, output = 0 } = {}) {
    ensureLoaded();
    const entry = parseEntry({ session, seq, ts: ts ?? now(), model, input, cacheRead, output });
    if (!entry) return false;
    const key = `${entry.session}:${entry.seq}`;
    if (seen.has(key)) return false;
    seen.add(key);
    entries.push(entry);
    if (file) {
      try {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.appendFileSync(
          file,
          `${JSON.stringify({
            ts: entry.ts,
            session: entry.session,
            seq: entry.seq,
            model: entry.model,
            input: entry.input,
            cacheRead: entry.cacheRead,
            output: entry.output,
          })}\n`,
          'utf8',
        );
      } catch {
        // ignore write errors so telemetry never breaks the panel
      }
    }
    pruneIfNeeded(now(), false);
    return true;
  }

  function summarize(pricingCfg = null) {
    ensureLoaded();
    const currentNow = now();
    pruneIfNeeded(currentNow, false);
    const todayStart = localMidnightMs(currentNow);
    const weekStart = currentNow - 7 * DAY_MS;

    const today = { tokens: 0, costUsd: 0, requests: 0 };
    const week = { tokens: 0, costUsd: 0, requests: 0 };

    for (const e of entries) {
      if (e.tsMs < weekStart) continue;
      const tok = e.input + e.cacheRead + e.output;
      const cost = estimateCostUsd(e, pricingCfg);
      week.tokens += tok;
      week.costUsd += cost;
      week.requests += 1;
      if (e.tsMs >= todayStart) {
        today.tokens += tok;
        today.costUsd += cost;
        today.requests += 1;
      }
    }

    return { host: safeHost, today, week };
  }

  return { file, host: safeHost, record, summarize };
}
