// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  arbitrateAction,
  heuristicFallback,
  rollbackPromotion,
  runAutoPromote,
} from '../skills/team-memory/scripts/auto-promote.mjs';
import { saveMemory } from '../skills/team-memory/scripts/team-memory.mjs';
import { appendEpisode } from '../lib/dispatch-hub/session-window.mjs';
import { categorizeMemoryPath, scanStoreForSecrets, summarizeFileChanges } from '../skills/team-memory/scripts/memory-sync.mjs';

function makeTemp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-ap25-'));
  const storeDir = path.join(root, 'memory');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, storeDir, stateDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('arbitrateAction enforces authority hierarchy and ISO-8601 timestamp ordering', () => {
  const explicitRule = { authority: 'explicit-user', asOf: '2026-12-20T10:00:00.000Z' };
  const inferredCand = { authority: 'inferred-episode', observedAt: '2026-12-29T10:00:00.000Z' };
  assert.equal(arbitrateAction({ candidate: inferredCand, existing: explicitRule }).action, 'conflict-review');

  const cur = { authority: 'inferred-episode', asOf: '2026-12-28T12:00:00.000Z' };
  const olderSync = { authority: 'inferred-episode', observedAt: '2026-12-27T09:00:00.000Z' };
  assert.equal(arbitrateAction({ candidate: olderSync, existing: cur }).action, 'merge-history');

  const newer = { authority: 'verified-run', observedAt: '2026-12-29T12:00:00.000Z', effect: 'changes' };
  assert.equal(arbitrateAction({ candidate: newer, existing: cur }).action, 'supersede');

  const badDate = { authority: 'verified-run', observedAt: 'not-a-date', effect: 'changes' };
  assert.equal(arbitrateAction({ candidate: badDate, existing: cur }).action, 'conflict-review');
});

test('heuristicFallback generates distinct slugs for different topics in the same project', () => {
  const out = heuristicFallback([
    { id: 'e1', project: 'orchestra-kit', title: '以后都使用 Vitest 跑测试', preview: '' },
    { id: 'e2', project: 'orchestra-kit', title: '必须采用中文注释说明核心算法', preview: '' },
  ]);
  assert.equal(out.length, 2);
  assert.notEqual(out[0].slug, out[1].slug);
});

test('runAutoPromote consumes L1 episodes, archives superseded version, and rolls back cleanly', async () => {
  const { storeDir, stateDir, cleanup } = makeTemp();
  try {
    saveMemory(storeDir, {
      type: 'project',
      slug: 'sync-policy',
      title: 'Sync Policy v1',
      description: 'Memory sync policy',
      body: 'Old policy body',
      agent: 'auto-promote',
      authority: 'inferred-episode',
      asOf: '2026-12-20T00:00:00.000Z',
    });
    appendEpisode(storeDir, {
      ts: '2026-12-29T12:00:00.000Z',
      host: 'codex',
      deviceId: 'win-test-1',
      sessionId: 'sess-ap-1',
      project: 'orchestra-kit',
      situation: 'Upgrade memory sync policy to v2',
      outcome: 'Sharded JSONL episodes synced cleanly',
    }, { stateDir, env: { ORCHESTRA_KIT_HOME: stateDir } });

    const res = await runAutoPromote({
      storeDir,
      stateDir,
      env: { ORCHESTRA_KIT_HOME: stateDir, ORCHESTRA_KIT_NO_MEMORY_SYNC: '1' },
      force: true,
      runner: async () => JSON.stringify({
        candidates: [{
          tier: 'A',
          type: 'project',
          slug: 'sync-policy',
          title: 'Sync Policy v2',
          description: 'Memory sync policy',
          body: 'New v2 policy with L1 episodes',
          reason: 'explicit update',
          conflictWith: '',
          sourceIds: ['ep:2026-12:win-test-1:00001'],
        }],
      }),
    });
    assert.equal(res.promoted.length, 1);
    assert.equal(res.promoted[0].action, 'supersede');
    const savedDoc = fs.readFileSync(path.join(storeDir, 'project', 'project_sync-policy.md'), 'utf8');
    assert.ok(savedDoc.includes('authority: verified-run') || savedDoc.includes('authority: "verified-run"'), 'saved authority must match arbitrated authority');
    const supArchive = res.promoted[0].supersededArchive;
    assert.ok(supArchive && fs.existsSync(path.join(storeDir, supArchive)));
    assert.ok(savedDoc.includes('New v2 policy'));

    rollbackPromotion(storeDir, res.promoted[0].id, { stateDir });
    assert.ok(fs.readFileSync(path.join(storeDir, 'project', 'project_sync-policy.md'), 'utf8').includes('Old policy body'));
    assert.equal(fs.existsSync(path.join(storeDir, supArchive)), false);

    // Rollback rejects tampered path traversal outside storeDir
    const logFile = path.join(stateDir, 'telemetry', 'promotion-log.jsonl');
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
    fs.appendFileSync(logFile, JSON.stringify({
      id: 'evil-rb',
      action: 'supersede',
      relPath: '../escape.md',
      backupDir: path.join(storeDir, '..', 'outside'),
    }) + '\n');
    assert.throws(() => rollbackPromotion(storeDir, 'evil-rb', { stateDir }), (err) => err?.code === 'INVALID_PATH');
  } finally {
    cleanup();
  }
});

test('memory-sync categorizes episodes/ and blocks secrets in JSONL shards', () => {
  assert.deepEqual(categorizeMemoryPath('episodes/2026-12/ep-win-1.jsonl'), { category: 'episodes', type: 'episodes' });
  const sum = summarizeFileChanges([
    { status: 'A', path: 'episodes/2026-12/ep-win-1.jsonl', category: 'episodes' },
    { status: 'M', path: 'project/project_demo.md', category: 'curated' },
  ]);
  assert.equal(sum.byCategory.episodes, 1);
  assert.equal(sum.byCategory.curated, 1);

  const { storeDir, cleanup } = makeTemp();
  try {
    const epDir = path.join(storeDir, 'episodes', '2026-12');
    fs.mkdirSync(epDir, { recursive: true });
    const fakeSecret = 'sk-' + '1234567890'.repeat(3);
    fs.writeFileSync(path.join(epDir, 'ep-leak.jsonl'), JSON.stringify({ note: fakeSecret }) + '\n');
    const scan = scanStoreForSecrets(storeDir, ['episodes/2026-12/ep-leak.jsonl']);
    assert.equal(scan.ok, false);
    assert.deepEqual(scan.files, ['episodes/2026-12/ep-leak.jsonl']);
  } finally {
    cleanup();
  }
});
