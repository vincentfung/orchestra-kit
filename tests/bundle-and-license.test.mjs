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
  test('LICENSE uses MIT with Commons Clause v1.0 under vincent attribution', () => {
    const license = fs.readFileSync(path.join(ROOT, 'LICENSE'), 'utf8');
    assert.match(license, /^MIT License with Commons Clause v1\.0/);
    assert.ok(license.includes('Software: Orchestra Kit (orchestra-kit)'));
    assert.ok(license.includes('Licensor: vincent'));
    assert.ok(license.includes('Copyright (c) 2026 vincent'));
    assert.ok(!/Justin Chen|interjc/i.test(license));

    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
    assert.equal(manifest.name, 'orchestra-kit');
    assert.equal(manifest.displayName, 'Orchestra Kit');
    assert.equal(manifest.version, '2.0.0-alpha.1');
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
