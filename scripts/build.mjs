#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Build (and optionally install) the Antigravity plugin bundle.
//
//   node scripts/build.mjs [--out dir] [--install] [--install-dir dir] [--skip-tests] [--force]

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runChecks } from './check-bundle.mjs';
import { buildTarget, defaultTargetOut, resolveTargets, verifyTarget } from '../targets/index.mjs';
import { syncLicenses as syncTargetLicenses } from '../targets/common.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BUNDLE_ITEMS = ['plugin.json', 'hooks.json', 'LICENSE', 'NOTICE', 'README.md', 'assets', 'agents', 'skills', 'lib', 'sidecars'];
const BUNDLE_SCRIPTS = ['board.mjs', 'run-external.mjs', 'hook-telemetry.mjs', 'hook-bridge.mjs', 'panel.mjs'];

export function parseArgs(argv) {
  const o = { root: ROOT, out: null, target: 'antigravity', install: false, installDir: null, skipTests: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--install') o.install = true;
    else if (a === '--skip-tests') o.skipTests = true;
    else if (a === '--force') o.force = true;
    else if (a === '--target') o.target = argv[++i] ?? 'antigravity';
    else if (a === '--out') o.out = path.resolve(argv[++i] ?? '');
    else if (a === '--install-dir') o.installDir = path.resolve(argv[++i] ?? '');
    else if (a === '--root') o.root = path.resolve(argv[++i] ?? '');
    else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

function copyTree(src, dst) {
  fs.mkdirSync(dst, { recursive: true });
  for (const e of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) copyTree(s, d);
    else fs.copyFileSync(s, d);
  }
}

export function syncLicenses(root) {
  const license = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8');
  const skills = path.join(root, 'skills');
  for (const e of fs.readdirSync(skills, { withFileTypes: true })) {
    if (e.isDirectory()) fs.writeFileSync(path.join(skills, e.name, 'LICENSE'), license, 'utf8');
  }
}

export function assemble(root, out) {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
  for (const item of BUNDLE_ITEMS) {
    const src = path.join(root, item);
    const dst = path.join(out, item);
    if (fs.statSync(src).isDirectory()) copyTree(src, dst);
    else fs.copyFileSync(src, dst);
  }
  fs.mkdirSync(path.join(out, 'scripts'), { recursive: true });
  for (const s of BUNDLE_SCRIPTS) fs.copyFileSync(path.join(root, 'scripts', s), path.join(out, 'scripts', s));
}

export function verifyBundle(out, target = 'antigravity') {
  return verifyTarget(target, out);
}

export function installBundle(out, { installDir = null, force = false, env = process.env } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(out, 'plugin.json'), 'utf8'));
  const target = installDir || path.join(os.homedir(), '.gemini', 'config', 'plugins', manifest.name);
  let backup = null;
  if (fs.existsSync(target)) {
    let current = null;
    try {
      current = JSON.parse(fs.readFileSync(path.join(target, 'plugin.json'), 'utf8'));
    } catch {
      current = null;
    }
    if (current && current.name !== manifest.name && !force) throw new Error(`refusing to replace plugin "${current.name}" at ${target}`);
    const home = env.ORCHESTRA_KIT_HOME || path.join(os.homedir(), '.orchestra-kit');
    backup = path.join(home, 'backups', `${manifest.name}-${current?.version || 'unknown'}-${Date.now()}`);
    copyTree(target, backup);
  }
  const home = env.ORCHESTRA_KIT_HOME || path.join(os.homedir(), '.orchestra-kit');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const stageRoot = path.join(home, 'staging');
  fs.mkdirSync(stageRoot, { recursive: true });
  const stage = path.join(stageRoot, `${manifest.name}-${process.pid}-${Date.now()}`);
  fs.rmSync(stage, { recursive: true, force: true });
  copyTree(out, stage);
  try {
    try {
      fs.rmSync(target, { recursive: true, force: true });
    } catch (e) {
      if (!e || !['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY'].includes(e.code)) throw e;
    }
    try {
      fs.renameSync(stage, target);
    } catch (e) {
      if (e && ['EBUSY', 'EPERM', 'EACCES', 'EXDEV', 'ENOTEMPTY', 'EEXIST'].includes(e.code)) {
        copyTree(stage, target);
      } else throw e;
    }
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
  return { target, backup };
}

export function build(opts = {}) {
  const root = path.resolve(opts.root || ROOT);
  const targets = resolveTargets(opts.target || 'antigravity');
  syncTargetLicenses(root);
  const errors = runChecks(root);
  if (errors.length) throw new Error(`checks failed:\n${errors.join('\n')}`);
  if (!opts.skipTests) {
    const r = spawnSync(process.execPath, ['--test', 'tests/*.test.mjs'], { cwd: root, stdio: 'inherit', windowsHide: true });
    if (r.status !== 0) throw new Error(`tests failed with exit code ${r.status}`);
  }

  const built = [];
  for (const t of targets) {
    const targetOut = opts.out && targets.length === 1
      ? path.resolve(opts.out)
      : defaultTargetOut(root, t);
    const info = buildTarget({ root, target: t, out: targetOut });
    const bundleErrors = verifyTarget(t, targetOut);
    if (bundleErrors.length) throw new Error(`${t} bundle verification failed:\n${bundleErrors.join('\n')}`);

    // Preserve legacy dist/orchestra-kit mirror when building default antigravity without custom --out
    if (t === 'antigravity' && !opts.out) {
      const legacyOut = path.join(root, 'dist', 'orchestra-kit');
      fs.rmSync(legacyOut, { recursive: true, force: true });
      copyTree(targetOut, legacyOut);
      built.push({ ...info, legacyOut });
    } else {
      built.push(info);
    }
  }

  if (targets.length === 1) {
    const single = built[0];
    const out = single.out;
    const result = { ok: true, target: single.target, out };
    if (opts.install) {
      if (single.target !== 'antigravity') {
        throw new Error(`use scripts/install.mjs --host ${single.target} to install ${single.target}`);
      }
      Object.assign(result, installBundle(out, opts));
    }
    return result;
  }

  return { ok: true, targets: built };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(build(parseArgs(process.argv.slice(2))), null, 2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
