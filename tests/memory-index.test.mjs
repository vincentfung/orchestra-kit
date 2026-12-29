// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildMemoryIndex,
  computeRecencyFactor,
  interleaveFusion,
  loadOrBuildIndex,
  memoryIndexPath,
  searchIndexedMemory,
  tokenizeMixed,
} from '../lib/dispatch-hub/memory-index.mjs';

function makeTempDirs() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-mem-idx-'));
  const storeDir = path.join(root, 'memory');
  const stateDir = path.join(root, 'state');
  for (const sub of ['user', 'feedback', 'project', 'reference', 'archive/superseded']) {
    fs.mkdirSync(path.join(storeDir, sub), { recursive: true });
  }
  return { root, storeDir, stateDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('tokenizeMixed splits identifiers, extracts CJK n-grams, and expands bilingual aliases', () => {
  const toks = tokenizeMixed('readCodexFocusedSession 弹窗 memory-sync.mjs');
  assert.ok(toks.includes('readcodexfocusedsession'));
  assert.ok(toks.includes('codex'));
  assert.ok(toks.includes('focused'));
  assert.ok(toks.includes('弹窗'));
  assert.ok(toks.includes('sync'));
  const popupAlias = tokenizeMixed('不要抢焦点外部浏览器');
  const shared = toks.filter((t) => t.startsWith('__alias_') && popupAlias.includes(t));
  assert.ok(shared.length >= 1, 'alias group should bridge 弹窗 and 外部浏览器');
});

test('computeRecencyFactor caps coarse dates at 0.5 and keeps user/feedback slow decay', () => {
  const nowMs = Date.parse('2026-08-15T00:00:00.000Z');
  const coarse = computeRecencyFactor({ type: 'project', validFrom: '2026', nowMs });
  assert.ok(coarse <= 0.5 && coarse > 0, `expected <= 0.5, got ${coarse}`);
  const prefOld = computeRecencyFactor({ type: 'feedback', asOf: '2024-01-01T00:00:00Z', nowMs });
  assert.ok(prefOld >= 0.95, `feedback should decay very slowly, got ${prefOld}`);
});

test('searchIndexedMemory normalizes BM25 to [0,1], filters superseded by default, and rebuilds corrupt cache', () => {
  const { storeDir, stateDir, cleanup } = makeTempDirs();
  try {
    fs.writeFileSync(path.join(storeDir, 'project', 'project_orchestra-kit.md'), [
      '---',
      'type: project',
      'title: "Orchestra Kit 同步与端口锁定"',
      'description: "开发或排查 memory-sync 超时"',
      'status: active',
      'confidence: 0.95',
      'entities: ["orchestra-kit", "memory-sync.mjs"]',
      'asOf: "2026-12-29T00:00:00.000Z"',
      '---',
      'memory-sync 使用分片 JSONL 与端口锁定避免超时。',
    ].join('\n'));
    fs.writeFileSync(path.join(storeDir, 'archive', 'superseded', 'project_old-sync.md'), [
      '---',
      'type: project',
      'title: "旧版单层 memory-sync 方案"',
      'status: superseded',
      'supersededBy: "project/project_orchestra-kit.md"',
      'confidence: 0.6',
      '---',
      '旧版 memory-sync 存在超时问题。',
    ].join('\n'));

    buildMemoryIndex(storeDir, { stateDir });
    const resDefault = searchIndexedMemory(storeDir, { query: 'memory-sync 端口 超时', stateDir });
    assert.equal(resDefault.items.length, 1);
    assert.equal(resDefault.items[0].relPath, 'project/project_orchestra-kit.md');
    assert.ok(resDefault.items[0].bm25Norm > 0 && resDefault.items[0].bm25Norm <= 1);
    assert.ok(resDefault.items[0].score > 0 && resDefault.items[0].score <= 1);

    const resAll = searchIndexedMemory(storeDir, { query: 'memory-sync', stateDir, includeSuperseded: true });
    assert.equal(resAll.items.length, 2);
    assert.ok(resAll.items.some((x) => x.status === 'superseded'));

    // Corrupt cache triggers automatic clean rebuild (both invalid JSON and malformed valid JSON)
    fs.writeFileSync(memoryIndexPath(stateDir), '{corrupt-json', 'utf8');
    const rebuilt = loadOrBuildIndex(storeDir, { stateDir });
    assert.equal(rebuilt.totalDocs, 2);

    fs.writeFileSync(memoryIndexPath(stateDir), JSON.stringify({
      schema: 1,
      fingerprint: rebuilt.fingerprint,
      docs: [{}],
      idf: null,
      avgdl: 0,
    }), 'utf8');
    const rebuilt2 = loadOrBuildIndex(storeDir, { stateDir });
    assert.equal(rebuilt2.totalDocs, 2);
    assert.ok(rebuilt2.idf && typeof rebuilt2.idf === 'object');
  } finally {
    cleanup();
  }
});

test('interleaveFusion preserves top hits from every arm without crowding out twins', () => {
  const armBm25 = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  const armEntity = [{ id: 'twin-ent' }, { id: 'b' }];
  const armProj = [{ id: 'twin-proj' }, { id: 'a' }];
  const fused = interleaveFusion([armBm25, armEntity, armProj], { limit: 4 });
  assert.deepEqual(fused.map((x) => x.id), ['a', 'twin-ent', 'twin-proj', 'b']);
});
