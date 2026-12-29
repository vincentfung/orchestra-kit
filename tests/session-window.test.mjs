// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  CUT_MARK,
  appendEpisode,
  archiveExpiredEpisodes,
  computeSessionContentHash,
  createSessionWindowManager,
  hasSavedEpisodeHash,
  listEpisodes,
} from '../lib/dispatch-hub/session-window.mjs';
import { runStopCapture } from '../skills/team-memory/scripts/hook-stop-capture.mjs';

function makeTemp() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-win-'));
  const storeDir = path.join(root, 'memory');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, storeDir, stateDir, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

test('session-window flushes on turn threshold, strips stdout, redacts secrets, and marks error tail truncation', () => {
  const { storeDir, stateDir, cleanup } = makeTemp();
  try {
    let t = Date.parse('2026-12-29T10:00:00.000Z');
    const mgr = createSessionWindowManager({
      storeDir,
      stateDir,
      hostScope: 'codex',
      env: { ORCHESTRA_KIT_DEVICE_ID: 'win-test-01' },
      config: { turnsPerWindow: 4, idleMinutes: 10, maxUnsavedSteps: 60, maxErrorTailChars: 80 },
      now: () => t,
    });

    const fakeSecret = 'sk-' + '1234567890'.repeat(3);
    mgr.ingest('sess-001', { kind: 'user', text: '修复 multi-target-build.test.mjs 超时问题并检查日志' }, { session: { workspace: 'D:/repo/orchestra-kit' } });
    mgr.ingest('sess-001', { kind: 'tool', tool: 'run_command', summary: `node --test api key ${fakeSecret}` });
    mgr.ingest('sess-001', { kind: 'tool.end', ok: false, error: 'X'.repeat(120) + 'ROOT_CAUSE_TIMEOUT' });
    mgr.ingest('sess-001', { kind: 'tool', tool: 'edit_file', summary: 'tests/multi-target-build.test.mjs' });
    mgr.ingest('sess-001', { kind: 'assistant', text: '已隔离测试目录，耗时降至 922ms' });
    const last = mgr.ingest('sess-001', { kind: 'tool', tool: 'run_command', summary: 'node --test' });

    assert.ok(last.flushed && !last.flushed.skipped);
    const list = listEpisodes(storeDir);
    assert.equal(list.total, 1);
    const ep = list.items[0];
    assert.equal(ep.trigger, 'turn-window');
    assert.equal(ep.deviceId, 'win-test-01');
    assert.equal(ep.lesson.candidate, true);
    assert.ok(!JSON.stringify(ep).includes(fakeSecret), 'secret must be redacted');
    assert.ok(ep.errors[0].includes('ROOT_CAUSE_TIMEOUT'));
    assert.ok(ep.errors[0].endsWith(CUT_MARK));
    assert.equal(hasSavedEpisodeHash(ep.contentHash, { stateDir }), true);
  } finally {
    cleanup();
  }
});

test('session-window sweeps idle buffer and archives episodes older than retention window', () => {
  const { storeDir, stateDir, cleanup } = makeTemp();
  try {
    let t = Date.parse('2026-12-29T10:00:00.000Z');
    const mgr = createSessionWindowManager({
      storeDir,
      stateDir,
      hostScope: 'zcode',
      env: { ORCHESTRA_KIT_DEVICE_ID: 'win-test-02' },
      config: { turnsPerWindow: 8, idleMinutes: 10 },
      now: () => t,
    });
    mgr.ingest('sess-idle', { kind: 'user', text: '检查 Zcode 会话聚焦逻辑是否正常同步' });
    assert.equal(mgr.getWindowStatus('sess-idle').state, 'active');
    t += 11 * 60_000;
    const swept = mgr.sweepIdle();
    assert.equal(swept.length, 1);
    assert.equal(swept[0].episode.trigger, 'idle-timeout');

    // Old episode shard (> 90 days) archives cleanly
    const oldRes = appendEpisode(storeDir, {
      ts: '2026-06-01T00:00:00.000Z',
      host: 'dsh',
      deviceId: 'win-old-01',
      sessionId: 'old-1',
      project: 'demo',
      situation: 'old task',
      outcome: 'done',
    }, { stateDir, now: () => Date.parse('2026-06-01T00:00:00.000Z') });
    const oldTime = new Date('2026-06-01T00:00:00.000Z');
    fs.utimesSync(oldRes.file, oldTime, oldTime);
    const archived = archiveExpiredEpisodes(storeDir, { retentionDays: 90, now: () => Date.parse('2026-12-29T00:00:00.000Z') });
    assert.equal(archived.length, 1);
    assert.ok(fs.existsSync(path.join(storeDir, 'archive', archived[0])));
  } finally {
    cleanup();
  }
});

test('hook-stop-capture skips duplicate inbox write when episode hash already exists', () => {
  const { storeDir, stateDir, root, cleanup } = makeTemp();
  try {
    const tr = path.join(root, 'transcript.jsonl');
    fs.writeFileSync(tr, JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{}, {}], content: 'Done fixing test.' }) + '\n');
    const env = {
      SHARED_MEMORY_DIR: storeDir,
      ORCHESTRA_KIT_HOME: stateDir,
      ORCHESTRA_KIT_NO_AUTO_PROMOTE: '1',
      ORCHESTRA_KIT_NO_MEMORY_SYNC: '1',
    };
    const payload = {
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      conversationId: 'conv-dup-1234',
      cwd: 'D:/repo/demo',
      lastUserInput: 'Fix unit test timeout',
      transcriptPath: tr,
    };
    // First seed episode with exact matching hash
    appendEpisode(storeDir, {
      host: 'antigravity',
      sessionId: payload.conversationId,
      project: 'demo',
      situation: 'Fix unit test timeout',
      outcome: 'Done fixing test.',
      turnRange: [0, 2],
    }, { stateDir, env });

    runStopCapture(JSON.stringify(payload), env);
    assert.equal(fs.existsSync(path.join(storeDir, 'inbox')), false, 'should not create duplicate inbox dir');

    // Different turnRange still deduplicates via computeSessionContentHash
    const payload2 = { ...payload, conversationId: 'conv-range-5678', lastUserInput: 'Fix unit test range mismatch' };
    appendEpisode(storeDir, {
      host: 'antigravity',
      sessionId: payload2.conversationId,
      project: 'demo',
      situation: payload2.lastUserInput,
      outcome: 'Done fixing test.',
      turnRange: [5, 9],
    }, { stateDir, env });
    assert.equal(hasSavedEpisodeHash(computeSessionContentHash({
      host: 'antigravity',
      sessionId: payload2.conversationId,
      project: 'demo',
      situation: payload2.lastUserInput,
      outcome: 'Done fixing test.',
    }), { stateDir, env }), true);
    runStopCapture(JSON.stringify(payload2), env);
    assert.equal(fs.existsSync(path.join(storeDir, 'inbox')), false, 'range-agnostic hash must block duplicate inbox write');
  } finally {
    cleanup();
  }
});

test('session-window ingests Hub events and scrubs AKIA/github_pat before entity extraction', () => {
  const { storeDir, stateDir, cleanup } = makeTemp();
  try {
    const awsKey = 'AKIA' + '1234567890ABCDEF';
    const mgr = createSessionWindowManager({
      storeDir,
      stateDir,
      hostScope: 'codex',
      env: { ORCHESTRA_KIT_DEVICE_ID: 'win-hub-01' },
      config: { turnsPerWindow: 8, idleMinutes: 10 },
    });
    mgr.ingest('sess-hub', { kind: 'session.start', title: 'Audit auth flow' });
    mgr.ingest('sess-hub', { kind: 'tool.start', name: 'run', summary: `check ${awsKey} test` });
    mgr.ingest('sess-hub', { kind: 'tool.end', ok: false, error: 'boom-detail' });
    mgr.ingest('sess-hub', { kind: 'session.summary', lastAsk: 'Audit auth flow', lastOutcome: 'Fixed auth flow' });
    const flushed = mgr.flush('sess-hub', 'manual');
    assert.ok(flushed && !flushed.skipped);
    assert.equal(flushed.episode.outcome, 'Fixed auth flow');
    assert.deepEqual(flushed.episode.errors, ['boom-detail']);
    assert.equal(JSON.stringify(flushed.episode.entities).includes(awsKey), false);
    assert.equal(JSON.stringify(flushed.episode).includes(awsKey), false);
  } finally {
    cleanup();
  }
});
