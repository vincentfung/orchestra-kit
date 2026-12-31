// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runChecks } from '../scripts/check-bundle.mjs';
import { build, syncLicenses, verifyBundle } from '../scripts/build.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let tmp;

before(() => {
  tmp = makeTempDir('bundle-test-');
});

after(() => removeDir(tmp));

describe('license attribution and clean-room bundle checks', () => {
  test('LICENSE uses AGPL-3.0-only with Section 7(b) and dual licensing under vincent attribution', () => {
    const license = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
    assert.match(license, /^GNU AFFERO GENERAL PUBLIC LICENSE/);
    assert.ok(license.includes('Version 3, 19 November 2007'));
    assert.ok(license.includes('Additional Terms under Section 7(b)'));
    assert.ok(license.includes('Software: Orchestra Kit (Universal Edition) (orchestra-kit)'));
    assert.ok(license.includes('Licensor: vincent'));
    assert.ok(license.includes('Copyright (c) 2026 vincent'));
    assert.ok(license.includes('COMMERCIAL-LICENSE.md'));
    assert.ok(!/Justin Chen|interjc/i.test(license));

    assert.ok(fs.existsSync(path.join(ROOT, 'COMMERCIAL-LICENSE.md')));
    assert.ok(fs.existsSync(path.join(ROOT, 'CONTRIBUTING.md')));

    const panelHtml = fs.readFileSync(path.join(ROOT, 'lib', 'dispatch-hub', 'panel.html'), 'utf8');
    assert.ok(panelHtml.includes('Orchestra Kit (Universal Edition)'));
    assert.ok(panelHtml.includes('2026 vincent'));
    assert.ok(panelHtml.includes('AGPL-3.0'));

    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'orchestra-kit');
    assert.equal(manifest.displayName, 'Orchestra Kit (Universal Edition)');
    assert.equal(manifest.version, '2.6.1');
    assert.equal(manifest.author.name, 'vincent');

    for (const entry of fs.readdirSync(path.join(ROOT, 'skills'), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const skillLic = fs.readFileSync(path.join(ROOT, 'skills', entry.name, 'LICENSE'), 'utf8');
      assert.equal(skillLic, license, `skills/${entry.name}/LICENSE must match root LICENSE`);
    }
  });

  test('runChecks passes on repository root after license sync', () => {
    syncLicenses(ROOT);
    const errors = runChecks(ROOT);
    assert.deepEqual(errors, []);
  });

  test('build assembles a clean Antigravity bundle without dev artifacts', () => {
    const out = path.join(tmp, 'dist-bundle');
    const res = build({ root: ROOT, out, skipTests: true });
    assert.equal(res.ok, true);
    assert.deepEqual(verifyBundle(out), []);
    assert.ok(!fs.existsSync(path.join(out, 'tests')));
    assert.ok(!fs.existsSync(path.join(out, 'docs')));
    assert.ok(!fs.existsSync(path.join(out, 'package.json')));
  });
});
