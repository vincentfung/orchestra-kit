#!/usr/bin/env node
// Build (and optionally install) the Antigravity plugin bundle.
//
//   node scripts/build.mjs [--out dir] [--install] [--install-dir dir] [--skip-tests] [--force]

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runChecks } from './check-bundle.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');
const BUNDLE_ITEMS = ['plugin.json', 'hooks.json', 'LICENSE', 'NOTICE', 'README.md', 'assets', 'agents', 'skills', 'lib', 'sidecars'];
const BUNDLE_SCRIPTS = ['board.mjs', 'run-external.mjs', 'hook-telemetry.mjs'];

export function parseArgs(argv) {
  const o = { root: ROOT, out: null, install: false, installDir: null, skipTests: false, force: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--install') o.install = true;
    else if (a === '--skip-tests') o.skipTests = true;
    else if (a === '--force') o.force = true;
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

export function verifyBundle(out) {
  const errors = [];
  const need = [
    'plugin.json', 'hooks.json', 'LICENSE', 'NOTICE', 'README.md', 'assets/logo.svg',
    'agents/team-reviewer.md', 'agents/team-reviewer-deep.md', 'agents/team-liaison.md', 'agents/team-skill-router.md',
    'skills/orchestra-kit/SKILL.md', 'skills/skill-dispatcher/SKILL.md', 'skills/team-memory/SKILL.md',
    'skills/external-delegation/SKILL.md', 'skills/team-handover/SKILL.md',
    'lib/dispatch-hub/server.mjs', 'lib/dispatch-hub/panel.html', 'lib/dispatch-hub/icons.mjs',
    'sidecars/dispatch-monitor/sidecar.json', 'sidecars/dispatch-monitor/main.mjs',
    ...BUNDLE_SCRIPTS.map((s) => `scripts/${s}`),
  ];
  for (const n of need) if (!fs.existsSync(path.join(out, n))) errors.push(`missing in bundle: ${n}`);
  for (const bad of ['tests', 'docs', '.git', 'node_modules', 'package.json']) {
    if (fs.existsSync(path.join(out, bad))) errors.push(`dev item leaked into bundle: ${bad}`);
  }
  return errors;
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
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const stage = `${target}.staging-${process.pid}`;
  fs.rmSync(stage, { recursive: true, force: true });
  copyTree(out, stage);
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
      fs.rmSync(stage, { recursive: true, force: true });
    } else throw e;
  }
  return { target, backup };
}

export function build(opts = {}) {
  const root = path.resolve(opts.root || ROOT);
  const out = path.resolve(opts.out || path.join(root, 'dist', 'orchestra-kit'));
  syncLicenses(root);
  const errors = runChecks(root);
  if (errors.length) throw new Error(`checks failed:\n${errors.join('\n')}`);
  if (!opts.skipTests) {
    const r = spawnSync(process.execPath, ['--test', 'tests/*.test.mjs'], { cwd: root, stdio: 'inherit' });
    if (r.status !== 0) throw new Error(`tests failed with exit code ${r.status}`);
  }
  assemble(root, out);
  const bundleErrors = verifyBundle(out);
  if (bundleErrors.length) throw new Error(`bundle verification failed:\n${bundleErrors.join('\n')}`);
  const result = { ok: true, out };
  if (opts.install) Object.assign(result, installBundle(out, opts));
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(build(parseArgs(process.argv.slice(2))), null, 2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
