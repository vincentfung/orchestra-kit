// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  evaluateThoughts,
  getOutdatedCounts,
  meetsInputGate,
  metricsFilePath,
  recordThoughtMetric,
} from '../lib/dispatch-hub/memory-thoughts.mjs';

function makeTemp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-th-'));
  const storeDir = path.join(root, 'memory');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(path.join(storeDir, 'feedback'), { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, storeDir, stateDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('meetsInputGate filters short commands and bare URLs', () => {
  assert.equal(meetsInputGate('/commit'), false);
  assert.equal(meetsInputGate('继续'), false);
  assert.equal(meetsInputGate('https://example.com/a/b'), false);
  assert.equal(meetsInputGate('Please refactor the memory sync retry logic now'), true);
  assert.equal(meetsInputGate('帮我检查一下记忆同步弹窗是否会抢焦点'), true);
});

test('evaluateThoughts emits high-confidence rules with natural provenance, deduplicates, and mutes after 2 outdated verdicts', () => {
  const { storeDir, stateDir, cleanup } = makeTemp();
  try {
    fs.writeFileSync(path.join(storeDir, 'feedback', 'feedback_no-popup.md'), [
      '---',
      'type: feedback',
      'title: "对话不要弹出窗口或把应用拉到前台"',
      'description: "调度工具或打开面板时禁止拉起外部浏览器"',
      'authority: explicit-user',
      'confidence: 0.96',
      'asOf: "2026-12-28T00:00:00.000Z"',
      '---',
      '默认不得弹出窗口或调用系统外部浏览器。',
    ].join('\n'));

    // Short query abstains
    const empty = evaluateThoughts({ storeDir, stateDir, query: '继续', config: { scoreThreshold: 0.4 } });
    assert.equal(empty.length, 0);

    const hits = evaluateThoughts({
      storeDir,
      stateDir,
      query: '帮我打开面板并确认不要弹出窗口拉起外部浏览器',
      host: 'codex',
      sessionId: 'sess-1',
      config: { scoreThreshold: 0.35, confidenceThreshold: 0.8 },
      recordEmit: true,
    });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].kind, 'rule');
    assert.ok(hits[0].sourceLabel.includes('2026-12-28'));
    assert.ok(hits[0].sourceLabel.includes('feedback'));

    // Dedup within session
    const dedup = evaluateThoughts({
      storeDir,
      stateDir,
      query: '帮我打开面板并确认不要弹出窗口拉起外部浏览器',
      sentMemoryIds: new Set([hits[0].provenanceId]),
      config: { scoreThreshold: 0.35, confidenceThreshold: 0.8 },
    });
    assert.equal(dedup.length, 0);

    // 2 outdated verdicts auto-mute the record and metrics.jsonl stores zero plaintext body
    recordThoughtMetric(stateDir, { event: 'thought.feedback', memoryId: hits[0].provenanceId, verdict: 'outdated', host: 'codex' });
    recordThoughtMetric(stateDir, { event: 'thought.feedback', memoryId: hits[0].provenanceId, verdict: 'outdated', host: 'codex' });
    assert.equal(getOutdatedCounts(stateDir).get(hits[0].provenanceId), 2);
    const muted = evaluateThoughts({
      storeDir,
      stateDir,
      query: '帮我打开面板并确认不要弹出窗口拉起外部浏览器',
      config: { scoreThreshold: 0.35, confidenceThreshold: 0.8 },
    });
    assert.equal(muted.length, 0);
    const rawMetrics = fs.readFileSync(metricsFilePath(stateDir), 'utf8');
    assert.ok(!rawMetrics.includes('默认不得弹出窗口'), 'metrics.jsonl must not store plaintext memory body');
  } finally {
    cleanup();
  }
});

test('getOutdatedCounts tracks consecutive trailing outdated verdicts only', () => {
  const { stateDir, cleanup } = makeTemp();
  try {
    const id = 'feedback/feedback_streak.md';
    recordThoughtMetric(stateDir, { event: 'thought.feedback', memoryId: id, verdict: 'outdated' });
    recordThoughtMetric(stateDir, { event: 'thought.feedback', memoryId: id, verdict: 'used' });
    recordThoughtMetric(stateDir, { event: 'thought.feedback', memoryId: id, verdict: 'outdated' });
    assert.equal(getOutdatedCounts(stateDir).get(id), 1);
    recordThoughtMetric(stateDir, { event: 'thought.feedback', memoryId: id, verdict: 'outdated' });
    assert.equal(getOutdatedCounts(stateDir).get(id), 2);
    recordThoughtMetric(stateDir, { event: 'thought.feedback', memoryId: id, verdict: 'all_clear' });
    recordThoughtMetric(stateDir, { event: 'thought.feedback', memoryId: id, verdict: 'outdated' });
    assert.equal(getOutdatedCounts(stateDir).get(id), 1);
  } finally {
    cleanup();
  }
});
