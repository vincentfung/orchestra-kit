// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkSilentSubprocesses } from '../scripts/check-bundle.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let tmp;

before(() => {
  tmp = makeTempDir('silent-proc-guard-');
});

after(() => removeDir(tmp));

describe('silent subprocess policy guard', () => {
  test('entire repository passes checkSilentSubprocesses with zero violations', () => {
    const errors = checkSilentSubprocesses(REPO_ROOT, []);
    assert.deepEqual(errors, []);
  });

  test('detects missing windowsHide, shell: true, and interactive cmd /k in child_process callers', () => {
    const dir = path.join(tmp, 'bad-repo');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'bad.mjs'),
      [
        "import { spawn, spawnSync } from 'node:child_process';",
        "spawnSync('taskkill', ['/pid', '1', '/T', '/F'], { stdio: 'ignore' });",
        "spawn('node', ['-v'], { windowsHide: true, shell: true });",
        "spawn('cmd.exe', ['/k', 'dir'], { windowsHide: true });",
      ].join('\n'),
      'utf8',
    );
    const errors = checkSilentSubprocesses(dir, []);
    assert.ok(errors.some((e) => e.includes('bad.mjs:2') && e.includes('windowsHide: true')));
    assert.ok(errors.some((e) => e.includes('bad.mjs:3') && e.includes('shell: true')));
    assert.ok(errors.some((e) => e.includes('bad.mjs:4') && e.includes('interactive console launcher')));
  });

  test('allows compliant windowsHide: true calls and ignores RegExp/SQLite .exec() in non-child_process files', () => {
    const dir = path.join(tmp, 'good-repo');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'ok.mjs'),
      [
        "import { spawn, spawnSync } from 'node:child_process';",
        "// Comment containing spawn('bad') must be ignored",
        "const url = 'http://127.0.0.1:8080/api';",
        "spawnSync('node', ['-v', url], {",
        "  stdio: 'ignore',",
        "  windowsHide: true,",
        "});",
        "spawn('node', ['-e', 'process.exit(0)'], { windowsHide: true, detached: true, stdio: 'ignore' });",
      ].join('\n'),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dir, 'regex-and-db.mjs'),
      [
        "export function parse(s, db) {",
        "  db.exec('SELECT 1');",
        "  return /foo/.exec(s);",
        "}",
      ].join('\n'),
      'utf8',
    );
    const errors = checkSilentSubprocesses(dir, []);
    assert.deepEqual(errors, []);
  });
});
