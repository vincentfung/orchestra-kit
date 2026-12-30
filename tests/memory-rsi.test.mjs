// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  buildRsiHealthSummary,
  computeEffectivenessScore,
  detectCrossLayerProposals,
  evaluateLifecycleTransition,
  isConstitutionalRecord,
  loadRsiMetrics,
  recordRsiOutcome,
} from '../lib/dispatch-hub/memory-rsi.mjs';
import { clearTaxonomyPolicyCache, loadTaxonomyPolicy } from '../lib/dispatch-hub/memory-policy.mjs';
import { searchIndexedMemory } from '../lib/dispatch-hub/memory-index.mjs';
import { createSessionWindowManager } from '../lib/dispatch-hub/session-window.mjs';
import { saveMemory, sliceMemoryForBrief } from '../skills/team-memory/scripts/team-memory.mjs';
import { arbitrateAction } from '../skills/team-memory/scripts/auto-promote.mjs';
import { listCurated } from '../lib/dispatch-hub/memory-reader.mjs';
import { createHub } from '../lib/dispatch-hub/hub.mjs';
import { startServer } from '../lib/dispatch-hub/server.mjs';

function makeTmpPair(prefix = 'ok-rsi-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const storeDir = path.join(root, 'memory');
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(storeDir, { recursive: true });
  fs.mkdirSync(stateDir, { recursive: true });
  return { root, storeDir, stateDir, env: { ...process.env, SHARED_MEMORY_DIR: storeDir, ORCHESTRA_KIT_HOME: stateDir, ORCHESTRA_KIT_NO_MEMORY_SYNC: '1' } };
}

describe('memory-rsi (constitutional lock, E(r), 4-state lifecycle, proposals, slice)', () => {
  test('computeEffectivenessScore matches Laplace-smoothed formula', () => {
    assert.equal(computeEffectivenessScore({ used: 0, implicitPass: 0, outdated: 0, violation: 0 }), 0.5);
    assert.equal(computeEffectivenessScore({ used: 3, implicitPass: 2, outdated: 0, violation: 0 }), 0.8333);
    assert.equal(computeEffectivenessScore({ used: 0, implicitPass: 0, outdated: 2, violation: 0 }), 0.1667);
    assert.equal(computeEffectivenessScore({ used: 1, implicitPass: 0, outdated: 0, violation: 2 }), 0.2222);
  });

  test('constitutional records stay locked in RSI and auto-promote arbitration', () => {
    const rec = { id: 'user/redline.md', authority: 'explicit-user', revisable: false, lifecycle: 'active' };
    assert.equal(isConstitutionalRecord(rec), true);
    const ev = evaluateLifecycleTransition(rec, { used: 0, implicitPass: 0, outdated: 5, violation: 4, trailingOutdated: 5, sessions: new Set(['s1', 's2', 's3']) });
    assert.equal(ev.locked, true);
    assert.equal(ev.changed, false);
    assert.equal(ev.next, 'active');

    const arb = arbitrateAction({ candidate: { authority: 'verified-run' }, existing: rec });
    assert.equal(arb.action, 'conflict-review');
    assert.equal(arb.reason, 'constitutional-lock');
  });

  test('four-state lifecycle transitions follow deterministic gates', () => {
    const nowMs = Date.parse('2026-12-30T00:00:00.000Z');
    const cToS = evaluateLifecycleTransition(
      { lifecycle: 'candidate', updatedAt: '2026-12-28T00:00:00.000Z' },
      { sessions: new Set(['s1', 's2']) },
      { nowMs },
    );
    assert.equal(cToS.next, 'shadow');

    const sToA = evaluateLifecycleTransition(
      { lifecycle: 'shadow', updatedAt: '2026-12-28T00:00:00.000Z' },
      { used: 3, implicitPass: 2, outdated: 0, violation: 0, sessions: new Set(['s1', 's2', 's3']) },
      { nowMs },
    );
    assert.equal(sToA.next, 'active');

    const aToD = evaluateLifecycleTransition(
      { lifecycle: 'active', updatedAt: '2026-12-28T00:00:00.000Z' },
      { used: 0, implicitPass: 0, outdated: 2, violation: 0, trailingOutdated: 2, sessions: new Set(['s1', 's2']) },
      { nowMs },
    );
    assert.equal(aToD.next, 'deprecated');
  });

  test('session-window writes appliedRules and records implicit RSI outcomes', () => {
    const { root, storeDir, stateDir, env } = makeTmpPair();
    try {
      const wm = createSessionWindowManager({
        storeDir,
        stateDir,
        hostScope: 'test',
        env,
        config: { enabled: true, turnsPerWindow: 20 },
      });
      wm.recordInjectedRules('sess-ok', ['feedback/feedback_clean-rule.md']);
      wm.ingest('sess-ok', { kind: 'user', text: 'Run clean verification task' });
      wm.ingest('sess-ok', { kind: 'assistant', text: 'All passed cleanly' });
      const rOk = wm.flush('sess-ok', 'manual');
      assert.equal(rOk.skipped, false);
      assert.equal(rOk.episode.appliedRules[0].id, 'feedback/feedback_clean-rule.md');

      wm.recordInjectedRules('sess-bad', ['feedback/feedback_retry-guard.md']);
      wm.ingest('sess-bad', { kind: 'user', text: 'Try retry-guard operation' });
      wm.ingest('sess-bad', { kind: 'tool.error', error: 'retry-guard failed twice' });
      wm.flush('sess-bad', 'manual');

      const map = loadRsiMetrics(stateDir, env);
      assert.equal(map.get('feedback/feedback_clean-rule.md').implicitPass, 1);
      assert.equal(map.get('feedback/feedback_retry-guard.md').violation, 1);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('dual-mode cross-layer proposals work in zero-config and policy modes', () => {
    const zeroProps = detectCrossLayerProposals([
      { id: 'project/a.md', type: 'project', title: 'Always pin lockfile', workspace: 'ws1' },
      { id: 'project/b.md', type: 'project', title: 'Always pin lockfile', workspace: 'ws2' },
      { id: 'project/c.md', type: 'project', title: 'Always pin lockfile', workspace: 'ws3' },
    ], [], new Map());
    assert.equal(zeroProps.length, 1);
    assert.equal(zeroProps[0].kind, 'workspace-to-global');
    assert.equal(zeroProps[0].targetLifecycle, 'shadow');

    clearTaxonomyPolicyCache();
    const { root, storeDir, env } = makeTmpPair();
    try {
      fs.writeFileSync(path.join(storeDir, 'taxonomy.json'), JSON.stringify({
        schema: 1,
        defaultDomain: 'GEN',
        domains: { GEN: { label: 'G' }, DOMA: { label: 'A' }, DOMB: { label: 'B' } },
      }), 'utf8');
      const policy = loadTaxonomyPolicy(storeDir, { env });
      const polProps = detectCrossLayerProposals([
        { id: 'project/p1.md', type: 'project', domain: 'DOMA', project_id: 'DOMA-P01', title: 'Check schema first' },
        { id: 'project/p2.md', type: 'project', domain: 'DOMA', project_id: 'DOMA-P02', title: 'Check schema first' },
        { id: 'project/p3.md', type: 'project', domain: 'DOMA', project_id: 'DOMA-P03', title: 'Check schema first' },
        { id: 'reference/r1.md', type: 'reference', domain: 'DOMB', title: 'Check schema first' },
      ], [], new Map(), policy);
      assert.ok(polProps.some((p) => p.kind === 'project-to-domain' && p.targetLayer === 'L2:DOMA'));
      assert.ok(polProps.some((p) => p.kind === 'domain-to-global' && p.targetLayer === 'L1:GEN' && p.requiresHumanApproval));
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('saveMemory enforces constitutional lock + role lease, BM25 boosts domain, slice applies 30/35/35 quota', () => {
    clearTaxonomyPolicyCache();
    const { root, storeDir, stateDir, env } = makeTmpPair();
    try {
      fs.writeFileSync(path.join(storeDir, 'taxonomy.json'), JSON.stringify({
        schema: 1,
        name: 'synth-policy',
        defaultDomain: 'GEN',
        domains: { GEN: { label: 'G' }, DOMA: { label: 'Alpha' }, DOMB: { label: 'Beta' } },
        projectIdPattern: '^(DOMA|DOMB)-(P|C)\\d{2,}$',
        roleLeases: { restricted: { writeDomains: ['DOMA'], canEditConstitution: false } },
      }), 'utf8');

      saveMemory(storeDir, {
        type: 'user', slug: 'redline', title: 'Global safety rule', description: 'Never expose secrets',
        body: 'Always redact secrets in output and logs.', domain: 'GEN', revisable: false,
        authority: 'explicit-user', stateDir, env,
      });
      assert.throws(() => saveMemory(storeDir, {
        type: 'user', slug: 'redline', title: 'Overwrite attempt', description: 'bad',
        body: 'bad', agent: 'auto-promote', stateDir, env,
      }), (e) => e.code === 'CONSTITUTIONAL_LOCK');

      assert.throws(() => saveMemory(storeDir, {
        type: 'project', slug: 'bad-lease', title: 'Denied', description: 'denied',
        body: 'x', domain: 'DOMB', role: 'restricted', stateDir, env,
      }), (e) => e.code === 'ROLE_LEASE_VIOLATION');

      saveMemory(storeDir, {
        type: 'reference', slug: 'alpha-guide', title: 'Schema guide', description: 'Alpha guide',
        body: 'Use deterministic validation for schema checks.', domain: 'DOMA', project_id: 'DOMA-P01',
        workspace: 'alpha-app', stateDir, env,
      });
      saveMemory(storeDir, {
        type: 'reference', slug: 'beta-guide', title: 'Schema guide', description: 'Beta guide',
        body: 'Use deterministic validation for schema checks.', domain: 'DOMB', project_id: 'DOMB-P01',
        workspace: 'beta-app', stateDir, env,
      });
      saveMemory(storeDir, {
        type: 'reference', slug: 'old-dep', title: 'Deprecated schema tip', description: 'Old',
        body: 'Use deterministic validation for schema checks.', domain: 'DOMA', lifecycle: 'deprecated',
        stateDir, env,
      });

      const hits = searchIndexedMemory(storeDir, {
        query: 'schema validation',
        domain: 'DOMA',
        project_id: 'DOMA-P01',
        stateDir,
        env,
      }).items;
      assert.equal(hits[0].relPath, 'reference/reference_alpha-guide.md');
      assert.ok(!hits.some((h) => h.relPath === 'reference/reference_old-dep.md'));

      const sliced = sliceMemoryForBrief(storeDir, {
        task: 'schema validation secrets',
        domain: 'DOMA',
        project_id: 'DOMA-P01',
        limit: 5,
        maxBytes: 1800,
        stateDir,
        env,
      });
      assert.equal(sliced.mode, 'policy');
      assert.equal(sliced.domain, 'DOMA');
      assert.ok(sliced.quota.ratios.l1 === 0.3 && sliced.quota.ratios.l2 === 0.35 && sliced.quota.ratios.l3 === 0.35);
      assert.equal(sliced.items[0].relPath, 'user/user_redline.md');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('GET /api/memory/rsi returns health summary and policy metadata', async () => {
    clearTaxonomyPolicyCache();
    const { root, storeDir, stateDir, env } = makeTmpPair();
    saveMemory(storeDir, {
      type: 'feedback', slug: 'rule-one', title: 'Check build first', description: 'Run check',
      body: 'Always verify bundle before publish.', revisable: false, authority: 'explicit-user',
      stateDir, env,
    });
    recordRsiOutcome(stateDir, { memoryId: 'feedback/feedback_rule-one.md', outcome: 'implicit_pass', host: 'test', sessionId: 's1' }, env);

    const hub = createHub({ home: stateDir, memoryDir: storeDir, env });
    const srv = await startServer({ hub, token: 'tok-rsi-test', port: 0, version: '2.6.0' });
    try {
      const apiUrl = new URL('/api/memory/rsi', srv.url);
      apiUrl.searchParams.set('token', 'tok-rsi-test');
      const resp = await fetch(apiUrl);
      assert.equal(resp.status, 200);
      const data = await resp.json();
      assert.equal(data.ok, true);
      assert.equal(data.counts.constitutionalLocked, 1);
      assert.equal(data.policy.mode, 'zero-config');
      assert.equal(data.rules[0].locked, true);
    } finally {
      await srv.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('R1 P0/P1 regressions: explicit-user lock default, hijack blocked, standardRef preserved, policy filters violations, GET /api/memory/rsi strictly read-only', async () => {
    clearTaxonomyPolicyCache();
    const { root, storeDir, stateDir, env } = makeTmpPair();
    const outsideFile = path.join(root, 'outside.txt');
    fs.writeFileSync(outsideFile, 'do-not-read\n', 'utf8');
    try {
      fs.writeFileSync(path.join(storeDir, 'taxonomy.json'), JSON.stringify({
        schema: 1,
        defaultDomain: 'GEN',
        domains: { GEN: { label: 'G' }, DOMA: { label: 'A' }, DOMB: { label: 'B' } },
        roleLeases: { rolea: { writeDomains: ['DOMA'], canEditConstitution: false } },
      }), 'utf8');

      // P1-1: explicit-user defaults revisable=false -> constitutional lock
      saveMemory(storeDir, {
        type: 'user', slug: 'explicit-rule', title: 'Explicit user law', description: 'Must lock',
        body: 'Locked by default.', authority: 'explicit-user', domain: 'GEN', stateDir, env,
      });
      const curated = listCurated(storeDir).items;
      const lockedRec = curated.find((x) => x.id === 'user/user_explicit-rule.md');
      assert.equal(lockedRec.locked, true);
      assert.equal(lockedRec.revisable, false);

      // P1-2: non-auto-promote role without canEditConstitution cannot overwrite locked record
      assert.throws(() => saveMemory(storeDir, {
        type: 'user', slug: 'explicit-rule', title: 'Tamper', description: 'bad',
        body: 'bad', agent: 'manual', role: 'rolea', stateDir, env,
      }), (e) => e.code === 'CONSTITUTIONAL_LOCK');
      // P1-2 (R2): omitting role also cannot bypass constitutional lock
      assert.throws(() => saveMemory(storeDir, {
        type: 'user', slug: 'explicit-rule', title: 'Tamper no role', description: 'bad',
        body: 'bad', agent: 'bot-1', stateDir, env,
      }), (e) => e.code === 'CONSTITUTIONAL_LOCK');

      // P1-2: rolea cannot hijack DOMB record by passing domain:'DOMA'
      saveMemory(storeDir, {
        type: 'reference', slug: 'domb-rec', title: 'Beta rule', description: 'Beta',
        body: 'Beta body.', domain: 'DOMB', standardRef: { path: outsideFile, sha256: 'deadbeef' },
        stateDir, env,
      });
      assert.throws(() => saveMemory(storeDir, {
        type: 'reference', slug: 'domb-rec', title: 'Hijack', description: 'bad',
        body: 'bad', domain: 'DOMA', role: 'rolea', stateDir, env,
      }), (e) => e.code === 'ROLE_LEASE_VIOLATION');

      // P1-6: camelCase standardRef preserved across updates
      saveMemory(storeDir, {
        type: 'reference', slug: 'domb-rec', title: 'Beta rule', description: 'Beta updated',
        body: 'Updated body.', domain: 'DOMB', projectId: 'DOMB-P01', stateDir, env,
      });
      const updated = listCurated(storeDir).items.find((x) => x.id === 'reference/reference_domb-rec.md');
      assert.equal(updated.standard_ref.sha256, 'deadbeef');

      // P1-5: policy cross-layer proposal excludes violated/deprecated records
      const violMetrics = new Map([['project/p1.md', { violation: 3 }]]);
      const policy = loadTaxonomyPolicy(storeDir, { env });
      const filteredProps = detectCrossLayerProposals([
        { id: 'project/p1.md', type: 'project', domain: 'DOMA', project_id: 'DOMA-P01', title: 'Bad rule' },
        { id: 'project/p2.md', type: 'project', domain: 'DOMA', project_id: 'DOMA-P02', title: 'Bad rule' },
        { id: 'project/p3.md', type: 'project', domain: 'DOMA', project_id: 'DOMA-P03', title: 'Bad rule' },
      ], [], violMetrics, policy);
      assert.equal(filteredProps.length, 0);

      // P0-1 + P1-7: GET /api/memory/rsi does NOT read outside file and does NOT write episodes/window state
      const epDir = path.join(storeDir, 'episodes');
      const epBefore = fs.existsSync(epDir) ? fs.readdirSync(epDir, { recursive: true }).length : 0;
      const wsFile = path.join(stateDir, 'session-window-state.json');
      const hub = createHub({ home: stateDir, memoryDir: storeDir, env });
      const srv = await startServer({ hub, token: 'tok-ro', port: 0, version: '2.6.0' });
      try {
        const u = new URL('/api/memory/rsi', srv.url);
        u.searchParams.set('token', 'tok-ro');
        const r = await fetch(u);
        assert.equal(r.status, 200);
        const body = await r.json();
        assert.equal(body.standardRefDrift.items[0].status, 'remote-unverified');
        assert.equal(body.standardRefDrift.items[0].path, 'outside.txt');
        const epAfter = fs.existsSync(epDir) ? fs.readdirSync(epDir, { recursive: true }).length : 0;
        assert.equal(epAfter, epBefore);
        assert.equal(fs.existsSync(wsFile), false);
      } finally {
        await srv.close();
      }
      assert.equal(Number.isFinite(computeEffectivenessScore({ used: Infinity })), true);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
