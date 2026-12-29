// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createUsageLedger, ledgerPath } from '../lib/dispatch-hub/usage-ledger.mjs';

test('usage-ledger is host-scoped, deduplicates (session, seq), summarizes today/7d, and prunes >14d', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-ledger-'));
  try {
    const fixedNow = Date.parse('2026-12-28T15:00:00.000Z');
    const l1 = createUsageLedger({ home, hostScope: 'codex', now: () => fixedNow });
    assert.equal(l1.file, ledgerPath(home, 'codex'));

    assert.equal(l1.record({ session: 's1', seq: 1, ts: fixedNow - 1000, model: 'gpt-5-codex', input: 1000, cacheRead: 4000, output: 500 }), true);
    // Duplicate ignored
    assert.equal(l1.record({ session: 's1', seq: 1, ts: fixedNow, model: 'gpt-5-codex', input: 9999, cacheRead: 0, output: 0 }), false);
    // 3 days ago (within 7d, not today)
    assert.equal(l1.record({ session: 's2', seq: 1, ts: fixedNow - 3 * 86_400_000, model: 'gpt-5-codex', input: 2000, cacheRead: 0, output: 500 }), true);
    // 20 days ago (should be pruned on reload)
    assert.equal(l1.record({ session: 's0', seq: 1, ts: fixedNow - 20 * 86_400_000, model: 'gpt-5-codex', input: 50_000, cacheRead: 0, output: 0 }), true);

    const l2 = createUsageLedger({ home, hostScope: 'codex', now: () => fixedNow });
    const sum = l2.summarize();
    assert.equal(sum.host, 'codex');
    assert.equal(sum.today.tokens, 5500);
    assert.equal(sum.today.requests, 1);
    assert.equal(sum.week.tokens, 8000);
    assert.equal(sum.week.requests, 2);

    // Reload dedup check
    assert.equal(l2.record({ session: 's1', seq: 1, ts: fixedNow, model: 'gpt-5-codex', input: 1000, cacheRead: 0, output: 0 }), false);

    // Verify 20-day entry was pruned from disk
    const lines = fs.readFileSync(l2.file, 'utf8').trim().split('\n');
    assert.equal(lines.length, 2);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
