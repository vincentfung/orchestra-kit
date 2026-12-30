// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import {
  checkStandardRefDrift,
  clearTaxonomyPolicyCache,
  extractLeadingTags,
  inferDomainFromContext,
  loadTaxonomyPolicy,
  validateMemoryMeta,
} from '../lib/dispatch-hub/memory-policy.mjs';

function makeTmp(prefix = 'ok-policy-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writePolicy(dir, obj) {
  const file = path.join(dir, 'taxonomy.json');
  fs.writeFileSync(file, typeof obj === 'string' ? obj : `${JSON.stringify(obj, null, 2)}\n`, 'utf8');
  return file;
}

const SYNTH_POLICY = {
  schema: 1,
  name: 'synth-team-policy',
  version: '2026-12-30_V1.0',
  defaultDomain: 'GEN',
  allowLegacyAliases: true,
  domains: {
    GEN: { label: 'General', bizLayerDefault: 'L1' },
    DOMA: { label: 'Domain Alpha', bizLayerDefault: 'L2' },
    DOMB: { label: 'Domain Beta', bizLayerDefault: 'L2', legacyAliases: ['OLD_B'] },
  },
  projectIdPattern: '^(DOMA|DOMB|OLD_B)-(P|C)\\d{2,}$',
  workspaceMap: {
    'alpha-app': 'DOMA',
    'beta-svc': 'DOMB',
  },
  roleLeases: {
    lead: { writeDomains: ['*'], canEditConstitution: false },
    rolea: { writeDomains: ['DOMA'], canEditConstitution: false },
    worker: { writeDomains: [], proposeOnly: true, canEditConstitution: false },
  },
  sliceBudget: {
    l1GlobalMaxRatio: 0.30,
    l2DomainMaxRatio: 0.35,
    l3ProjectMaxRatio: 0.35,
    l4ThoughtsMaxItems: 2,
  },
};

describe('memory-policy (optional taxonomy.json loader)', () => {
  test('zero-config when taxonomy.json is absent', () => {
    clearTaxonomyPolicyCache();
    const dir = makeTmp();
    try {
      const p = loadTaxonomyPolicy(dir, { env: {} });
      assert.equal(p.active, false);
      assert.equal(p.mode, 'zero-config');
      assert.equal(p.policyError, '');
      assert.equal(p.defaultDomain, 'global');
      const v = validateMemoryMeta({ domain: 'Custom', project_id: 'free-1', teamRole: 'worker' }, p);
      assert.equal(v.ok, true);
      assert.equal(v.leaseViolation, false);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('fail-open when taxonomy.json is corrupt or wrong schema', () => {
    clearTaxonomyPolicyCache();
    const dir = makeTmp();
    try {
      writePolicy(dir, '{bad json');
      const p1 = loadTaxonomyPolicy(dir, { env: {} });
      assert.equal(p1.active, false);
      assert.equal(p1.mode, 'zero-config');
      assert.match(p1.policyError, /invalid JSON/i);

      writePolicy(dir, { schema: 99, domains: { DOMA: { label: 'A' } } });
      // bump mtime slightly so quickKey refreshes
      const future = new Date(Date.now() + 2000);
      fs.utimesSync(path.join(dir, 'taxonomy.json'), future, future);
      const p2 = loadTaxonomyPolicy(dir, { env: {} });
      assert.equal(p2.active, false);
      assert.match(p2.policyError, /unsupported taxonomy\.json schema/i);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('hot reloads valid policy, maps legacy aliases, validates regex and role leases', () => {
    clearTaxonomyPolicyCache();
    const dir = makeTmp();
    try {
      writePolicy(dir, SYNTH_POLICY);
      const p = loadTaxonomyPolicy(dir, { env: {} });
      assert.equal(p.active, true);
      assert.equal(p.mode, 'policy');
      assert.equal(p.name, 'synth-team-policy');
      assert.equal(p.aliasMap.OLD_B, 'DOMB');

      // alias normalization + project_id prefix check
      const vAlias = validateMemoryMeta({ domain: 'OLD_B', project_id: 'OLD_B-P01', teamRole: 'lead' }, p);
      assert.equal(vAlias.ok, true);
      assert.equal(vAlias.domain, 'DOMB');
      assert.equal(vAlias.warnings.length, 0);

      // role lease denial
      const vDeny = validateMemoryMeta({ domain: 'DOMB', project_id: 'DOMB-P02', teamRole: 'rolea' }, p);
      assert.equal(vDeny.ok, false);
      assert.equal(vDeny.leaseViolation, true);

      // proposeOnly denial
      const vWorker = validateMemoryMeta({ domain: 'DOMA', teamRole: 'worker' }, p);
      assert.equal(vWorker.ok, false);
      assert.equal(vWorker.leaseViolation, true);

      // unknown domain falls back with warning
      const vUnk = validateMemoryMeta({ domain: 'UNKNOWN', project_id: 'bad-id' }, p);
      assert.equal(vUnk.domain, 'GEN');
      assert.ok(vUnk.warnings.some((w) => w.startsWith('unknown-domain')));
      assert.ok(vUnk.warnings.some((w) => w.startsWith('invalid-project-id')));

      // infer from workspaceMap
      assert.equal(inferDomainFromContext({ workspace: '/repo/alpha-app' }, p), 'DOMA');
      assert.equal(inferDomainFromContext({ project_id: 'DOMB-P09' }, p), 'DOMB');

      // hot reload updated version
      const updated = { ...SYNTH_POLICY, version: '2026-12-30_V2.0' };
      const f = writePolicy(dir, updated);
      const t2 = new Date(Date.now() + 4000);
      fs.utimesSync(f, t2, t2);
      const pReload = loadTaxonomyPolicy(dir, { env: {} });
      assert.equal(pReload.version, '2026-12-30_V2.0');
      assert.notEqual(pReload.sha256, p.sha256);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('extractLeadingTags parses bracket prefixes and ignores markdown links/URLs', () => {
    clearTaxonomyPolicyCache();
    const dir = makeTmp();
    try {
      writePolicy(dir, SYNTH_POLICY);
      const p = loadTaxonomyPolicy(dir, { env: {} });
      const t1 = extractLeadingTags('## time=2026-12-30T00:00:00Z | agent=bot\n[DOMA] [DOMA-P03] Fixed edge case', p);
      assert.equal(t1.domain, 'DOMA');
      assert.equal(t1.project_id, 'DOMA-P03');

      const t2 = extractLeadingTags('[OLD_B] Legacy entry', p);
      assert.equal(t2.domain, 'DOMB');

      const tLink = extractLeadingTags('[Read doc](https://example.com/spec) not a tag', p);
      assert.equal(tLink.domain, '');
      assert.equal(tLink.project_id, '');

      const tRef = extractLeadingTags('[DOMA][ref] reference link', p);
      assert.equal(tRef.domain, '');

      const tEmptyLink = extractLeadingTags('[DOMA]() empty link', p);
      assert.equal(tEmptyLink.domain, '');

      const tUrl = extractLeadingTags('https://example.com/[DOMA]', p);
      assert.equal(tUrl.domain, '');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P0/P1 regressions: fail-closed drift roots, ReDoS rejection, same-ms hot reload, empty writeDomains denies', () => {
    clearTaxonomyPolicyCache();
    const root = makeTmp();
    const storeDir = path.join(root, 'store');
    const outsideFile = path.join(root, 'outside-secret.txt');
    fs.mkdirSync(storeDir, { recursive: true });
    fs.writeFileSync(outsideFile, 'top-secret-bytes\n', 'utf8');
    const outsideSha = createHash('sha256').update('top-secret-bytes\n').digest('hex').slice(0, 16);
    try {
      // P0-1: empty roots must fail-closed without reading outside file or echoing absolute path
      const fc = checkStandardRefDrift([{ id: 'reference/x.md', standard_ref: { path: outsideFile, sha256: outsideSha } }]);
      assert.equal(fc.items[0].status, 'remote-unverified');
      assert.equal(fc.items[0].actualSha, '');
      assert.equal(fc.items[0].path, 'outside-secret.txt');

      // P1-4: nested quantifier ReDoS patterns rejected instantaneously
      const t0 = Date.now();
      writePolicy(storeDir, {
        ...SYNTH_POLICY,
        projectIdPattern: '^((a+))+$',
        roleLeases: { emptyrole: { writeDomains: [] }, aliasrole: { writeDomains: ['OLD_B'] } },
      });
      const pNested = loadTaxonomyPolicy(storeDir, { env: {} });
      assert.equal(pNested.projectIdRegex, null);
      assert.ok(Date.now() - t0 < 200);
      assert.equal(validateMemoryMeta({ domain: 'DOMA', teamRole: 'emptyrole' }, pNested).leaseViolation, true);
      assert.equal(validateMemoryMeta({ domain: 'DOMB', teamRole: 'aliasrole' }, pNested).ok, true);

      // P1-4: brace quantifier variant
      const f = writePolicy(storeDir, { ...SYNTH_POLICY, projectIdPattern: '^(a+){2,}$' });
      const fixedTs = new Date(Date.now() + 5000);
      fs.utimesSync(f, fixedTs, fixedTs);
      const pBrace = loadTaxonomyPolicy(storeDir, { env: {} });
      assert.equal(pBrace.projectIdRegex, null);

      // Same mtime + same byte size still invalidates cache via content sha256
      writePolicy(storeDir, { ...SYNTH_POLICY, version: '2026-12-30_V1.1' });
      fs.utimesSync(f, fixedTs, fixedTs);
      const pSameA = loadTaxonomyPolicy(storeDir, { env: {} });
      writePolicy(storeDir, { ...SYNTH_POLICY, version: '2026-12-30_V1.2' });
      fs.utimesSync(f, fixedTs, fixedTs);
      const pSameB = loadTaxonomyPolicy(storeDir, { env: {} });
      assert.equal(pSameA.version, '2026-12-30_V1.1');
      assert.equal(pSameB.version, '2026-12-30_V1.2');
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  test('checkStandardRefDrift detects drift locally and marks cloud paths remote-unverified', () => {
    const dir = makeTmp();
    try {
      const docPath = path.join(dir, 'spec.md');
      fs.writeFileSync(docPath, 'Spec v1 content\n', 'utf8');
      const goodSha = createHash('sha256').update('Spec v1 content\n').digest('hex').slice(0, 16);
      const drift = checkStandardRefDrift([
        { id: 'reference/a.md', standard_ref: { path: 'spec.md', sha256: goodSha } },
        { id: 'reference/b.md', standard_ref: { path: 'spec.md', sha256: 'deadbeef00000000' } },
        { id: 'reference/c.md', standard_ref: { path: '/nonexistent/cloud/spec.md', sha256: goodSha } },
      ], undefined, { roots: [dir] });

      assert.equal(drift.checked, 3);
      assert.equal(drift.driftCount, 1);
      assert.equal(drift.remoteUnverifiedCount, 1);
      assert.equal(drift.items[0].status, 'ok');
      assert.equal(drift.items[1].status, 'drift');
      assert.equal(drift.items[2].status, 'remote-unverified');
      assert.equal(drift.items[2].path, 'spec.md');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  test('open-source core contains zero hardcoded personal taxonomy codes or private cloud paths', () => {
    const repoRoot = path.resolve(import.meta.dirname, '..');
    const scanRoots = ['lib', 'skills', 'scripts'].map((d) => path.join(repoRoot, d));
    const forbidden = [
      ['/', 'home', '/', 'box', '/', 'shared-standards'].join(''),
      ['10', '+', '1'].join(''),
      ['MED', '-P0'].join(''),
      ['M', 'YS'].join(''),
      ['W', 'RK'].join(''),
      ['Ok', 'i'].join(''),
      ['W', '00'].join(''),
      ['P', '00'].join(''),
      ['M', '00'].join(''),
    ];
    const hits = [];
    const walk = (d) => {
      for (const e of fs.readdirSync(d, { withFileTypes: true })) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) walk(full);
        else if (/\.(mjs|js|json|html)$/i.test(e.name)) {
          const text = fs.readFileSync(full, 'utf8');
          for (const pat of forbidden) {
            if (text.includes(pat)) {
              hits.push(`${path.relative(repoRoot, full)} -> ${pat}`);
            }
          }
        }
      }
    };
    for (const r of scanRoots) walk(r);
    assert.deepEqual(hits, [], `Personal taxonomy/private markers leaked into core:\n${hits.join('\n')}`);
  });
});
