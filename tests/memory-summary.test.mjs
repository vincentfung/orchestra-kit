import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildLocalDigest,
  buildSummaryPrompt,
  computeDigestHash,
  createSummaryService,
  detectSummaryProvider,
  detectSummaryProviders,
  parseDigestJson,
  resolveCommand,
} from '../lib/dispatch-hub/memory-summary.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('mem-summary-test-');
});

after(() => removeDir(tmp));

function sampleContext() {
  const curatedItems = [
    { id: 'user/user_docs.md', type: 'user', title: 'Document Versioning', description: 'Use YYYY-MM-DD_Vx.x', updatedAtMs: 1000 },
    { id: 'feedback/feedback_ro.md', type: 'feedback', title: 'Read-Only Analysis', description: 'Do not edit before approval', updatedAtMs: 2000 },
  ];
  const sessionSummary = {
    sessionId: 'sess1234-abcd',
    title: 'Add AI memory summary to panel',
    injected: true,
    userTurns: 2,
    completedSteps: 3,
    totalSteps: 4,
    completedTitles: ['Extend memory-reader', 'Create summary engine', 'Wire server'],
    skillsUsed: ['orchestra-kit', 'team-memory'],
    referencedFiles: ['MEMORY.md', 'user/user_docs.md'],
    recentAsks: ['Show memory details', 'Add AI session summary'],
    lastOutcome: 'Implemented L1 and L2 memory summary pipeline.',
    memoryCommands: [{ action: 'propose', detail: 'Proposed panel note', at: 3000 }],
    capturedEntries: [
      { id: 'inbox/2026-12-17/antigravity-notes.md#0', ts: '2026-12-17T01:00:00Z', date: '2026-12-17', agent: 'antigravity', project: 'orchestra-kit', title: 'Add AI memory summary', preview: 'First milestone.' },
      { id: 'inbox/2026-12-17/antigravity-notes.md#1', ts: '2026-12-17T02:00:00Z', date: '2026-12-17', agent: 'antigravity', project: 'orchestra-kit', title: 'Add AI memory summary', preview: 'Second update.' },
    ],
  };
  return { curatedItems, sessionSummary };
}

describe('memory-summary engine', () => {
  test('computeDigestHash tracks state changes and buildLocalDigest deduplicates captures', () => {
    const { curatedItems, sessionSummary } = sampleContext();
    const h1 = computeDigestHash(sessionSummary, curatedItems);
    assert.equal(h1.length, 16);
    assert.equal(computeDigestHash(sessionSummary, curatedItems), h1);

    const mutated = { ...sessionSummary, completedSteps: 4 };
    assert.notEqual(computeDigestHash(mutated, curatedItems), h1);

    const digest = buildLocalDigest(sessionSummary, curatedItems, { contentHash: h1, now: 1700000000000 });
    assert.equal(digest.mode, 'local');
    // Two identical topic+project captures collapsed into 1 cluster + 1 cmd cluster = 2
    assert.equal(digest.recordedToMemory.length, 2);
    assert.equal(digest.recordedToMemory[0].sourceIds.length, 2);
    assert.ok(digest.crossAgentGuidance.some((g) => g.includes('orchestra-kit')));
    assert.ok(digest.userProfile.roleTags.includes('Document Versioning'));
    assert.ok(digest.userProfile.establishedPreferences.some((p) => p.includes('Read-Only Analysis')));
    assert.ok(digest.userProfile.sessionSignals.some((s) => s.includes('Add AI session summary')));
  });

  test('buildSummaryPrompt redacts secrets and parseDigestJson parses fenced output', () => {
    const { curatedItems, sessionSummary } = sampleContext();
    const secret = 'sk-' + 'f'.repeat(24);
    const prompt = buildSummaryPrompt({ ...sessionSummary, lastOutcome: `Done ${secret}` }, curatedItems);
    assert.equal(prompt.includes('ffff'), false);
    assert.ok(prompt.includes('[redacted]'));

    const parsed = parseDigestJson('```json\n{"recordedToMemory":[{"topic":"T1","detail":"D1","scope":"inbox","sourceIds":["a"]}],"crossAgentGuidance":["G1"],"userProfile":{"roleTags":["R1"],"establishedPreferences":["P1"],"sessionSignals":["S1"]}}\n```');
    assert.equal(parsed.recordedToMemory[0].topic, 'T1');
    assert.deepEqual(parsed.crossAgentGuidance, ['G1']);
    assert.deepEqual(parsed.userProfile.roleTags, ['R1']);
    assert.equal(parseDigestJson('not json at all'), null);
  });

  test('createSummaryService caches AI output by hash, deduplicates concurrent calls, and falls back gracefully', async () => {
    const home = path.join(tmp, 'home-srv');
    const { curatedItems, sessionSummary } = sampleContext();
    let calls = 0;
    let releaseRunner;
    const svc = createSummaryService({
      home,
      runner: async () => {
        calls += 1;
        await new Promise((r) => { releaseRunner = r; });
        return JSON.stringify({
          recordedToMemory: [{ topic: 'AI Topic', detail: 'AI consolidated note', scope: 'inbox', sourceIds: ['inbox/2026-12-17/antigravity-notes.md#0'] }],
          crossAgentGuidance: ['Reuse MEMORY.md first'],
          userProfile: { roleTags: ['Architect'], establishedPreferences: ['Read-only reviews'], sessionSignals: ['Prefers Chinese UX'] },
        });
      },
    });

    // Initially returns L1 local digest
    const d0 = svc.getDigest(sessionSummary, curatedItems);
    assert.equal(d0.mode, 'local');
    assert.equal(d0.aiAvailable, true);

    // Concurrent calls share the same in-flight promise (calls === 1)
    const p1 = svc.generateAiDigest(sessionSummary, curatedItems);
    const p2 = svc.generateAiDigest(sessionSummary, curatedItems);
    assert.equal(svc.getDigest(sessionSummary, curatedItems).inFlight, true);
    releaseRunner();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(calls, 1);
    assert.equal(r1.ok, true);
    assert.equal(r1.digest.mode, 'ai');
    assert.equal(r2.digest.mode, 'ai');

    // Subsequent getDigest hits disk cache
    const cached = svc.getDigest(sessionSummary, curatedItems);
    assert.equal(cached.mode, 'ai');
    assert.equal(cached.recordedToMemory[0].topic, 'AI Topic');

    // Non-forced generateAiDigest skips runner on cache hit
    const r3 = await svc.generateAiDigest(sessionSummary, curatedItems);
    assert.equal(r3.cached, true);
    assert.equal(calls, 1);

    // Cache file lives strictly under home/telemetry/summaries
    assert.ok(fs.existsSync(path.join(home, 'telemetry', 'summaries', `${sessionSummary.sessionId}.json`)));

    // Forced call when provider errors falls back cleanly to L1
    const failSvc = createSummaryService({
      home: path.join(tmp, 'home-fail'),
      runner: async () => { throw new Error('cli crashed'); },
    });
    const fb = await failSvc.generateAiDigest(sessionSummary, curatedItems);
    assert.equal(fb.ok, false);
    assert.equal(fb.fallback, true);
    assert.equal(fb.digest.mode, 'local');
    assert.match(fb.reason, /cli crashed/);
  });

  test('detectSummaryProvider respects ORCHESTRA_KIT_SUMMARY_PROVIDER=none', () => {
    const prov = detectSummaryProvider({ ORCHESTRA_KIT_SUMMARY_PROVIDER: 'none' }, { home: path.join(tmp, 'none') });
    assert.deepEqual(prov, { available: false, provider: 'none' });
  });

  test('resolveCommand prefers PATHEXT (.cmd/.exe) on Windows over extensionless shim, and detectSummaryProviders lists fallbacks', () => {
    const binDir = path.join(tmp, 'win-bin');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'claude'), '#!/bin/sh\necho posix\n');
    fs.writeFileSync(path.join(binDir, 'claude.cmd'), '@echo off\r\n');
    fs.writeFileSync(path.join(binDir, 'codex.cmd'), '@echo off\r\n');

    const env = { PATH: binDir, PATHEXT: '.EXE;.CMD;.BAT;.COM' };
    const found = resolveCommand('claude', env);
    if (process.platform === 'win32') {
      assert.equal(path.basename(found).toLowerCase(), 'claude.cmd');
    } else {
      assert.ok(found);
    }

    const list = detectSummaryProviders(env, { home: path.join(tmp, 'multi-prov') });
    assert.deepEqual(list.map((p) => p.cli), ['claude', 'codex']);
  });

  test('cools down failing providers to stop repeated timeout storms and clears on force retry or expiry', async () => {
    const home = path.join(tmp, 'home-cooldown');
    const { curatedItems, sessionSummary } = sampleContext();
    let clock = 1_700_000_000_000;
    let calls = 0;
    let shouldFail = true;
    const svc = createSummaryService({
      home,
      now: () => clock,
      providerCooldownMs: 60_000,
      runner: async () => {
        calls += 1;
        if (shouldFail) throw new Error('AI summary timed out');
        return JSON.stringify({
          recordedToMemory: [{ topic: 'Recovered', detail: 'OK', scope: 'inbox', sourceIds: [] }],
          crossAgentGuidance: [],
          userProfile: { roleTags: [], establishedPreferences: [], sessionSignals: [] },
        });
      },
    });

    const first = await svc.generateAiDigest(sessionSummary, curatedItems);
    assert.equal(first.ok, false);
    assert.equal(first.fallback, true);
    assert.equal(first.digest.aiCoolingDown, true);
    assert.equal(calls, 1);
    assert.equal(svc.getDigest(sessionSummary, curatedItems).aiCoolingDown, true);

    // Mutated contentHash still short-circuits during cooldown (no retry storm)
    const mutated = { ...sessionSummary, completedSteps: 99 };
    const skipped = await svc.generateAiDigest(mutated, curatedItems);
    assert.equal(skipped.ok, false);
    assert.equal(skipped.fallback, true);
    assert.equal(skipped.cooldown, true);
    assert.ok(skipped.retryAfterMs > 0 && skipped.retryAfterMs <= 60_000);
    assert.equal(calls, 1);

    // Explicit force retry bypasses cooldown and clears it on success
    shouldFail = false;
    const forced = await svc.generateAiDigest(mutated, curatedItems, { force: true });
    assert.equal(forced.ok, true);
    assert.equal(forced.digest.mode, 'ai');
    assert.equal(forced.digest.aiCoolingDown, false);
    assert.equal(calls, 2);

    // Fail again, then verify cooldown expires naturally after providerCooldownMs
    shouldFail = true;
    const failAgain = await svc.generateAiDigest({ ...mutated, completedSteps: 100 }, curatedItems);
    assert.equal(failAgain.ok, false);
    assert.equal(calls, 3);
    clock += 61_000;
    shouldFail = false;
    const recovered = await svc.generateAiDigest({ ...mutated, completedSteps: 101 }, curatedItems);
    assert.equal(recovered.ok, true);
    assert.equal(recovered.digest.mode, 'ai');
    assert.equal(calls, 4);
  });

  test('guards all Windows taskkill spawn calls with windowsHide: true', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
    for (const rel of ['lib/dispatch-hub/memory-summary.mjs', 'scripts/run-external.mjs']) {
      const src = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      const matches = [...src.matchAll(/spawnSync\(\s*['"]taskkill['"][\s\S]{0,220}?\}\s*\)/g)];
      assert.ok(matches.length >= 1, `expected taskkill call in ${rel}`);
      for (const m of matches) {
        assert.match(m[0], /windowsHide:\s*true/, `missing windowsHide: true in ${rel}: ${m[0]}`);
      }
    }
  });
});
