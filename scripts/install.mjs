#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Cross-host installer for Orchestra Kit (Universal Edition) v2.5.0.
// Installs safely with per-host backups onto:
//   - antigravity (~/.gemini/config/plugins/orchestra-kit)
//   - codex       (~/.codex/plugins/cache/personal/orchestra-kit/<version> + `codex mcp add`)
//   - zcode       (~/.zcode/plugin-workspace/orchestra-kit)
//   - dsh         (dsh plugin --profile <desktop|web> add <tgz>)
//
// Usage:
//   node scripts/install.mjs --host <antigravity|codex|zcode|dsh|all> [--dsh-profiles desktop,web] [--skip-build] [--skip-tests] [--skip-mcp] [--dry-run]

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build, installBundle } from './build.mjs';
import { resolveCommand } from './run-external.mjs';
import { defaultTargetOut, resolveTargets } from '../targets/index.mjs';
import { hubLockPath, readHubLock } from '../lib/dispatch-hub/store.mjs';
import {
  DEFAULT_SYNC_REPO,
  checkGhAvailable,
  loadSyncConfig,
  setupSync,
} from '../skills/team-memory/scripts/memory-sync.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..');

export function parseArgs(argv) {
  const o = {
    root: ROOT,
    host: 'all',
    dshProfiles: ['desktop', 'web'],
    skipBuild: false,
    skipTests: false,
    skipMcp: false,
    dryRun: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--host') o.host = argv[++i] ?? 'all';
    else if (a === '--dsh-profiles') o.dshProfiles = String(argv[++i] ?? 'desktop,web').split(',').map((s) => s.trim()).filter(Boolean);
    else if (a === '--skip-build') o.skipBuild = true;
    else if (a === '--skip-tests') o.skipTests = true;
    else if (a === '--skip-mcp') o.skipMcp = true;
    else if (a === '--dry-run') o.dryRun = true;
    else if (a === '--force') o.force = true;
    else if (a === '--root') o.root = path.resolve(argv[++i] ?? '');
    else if (a === '--help' || a === '-h') {
      console.log('Usage: install.mjs --host <antigravity|codex|zcode|dsh|all> [--dsh-profiles desktop,web] [--skip-build] [--skip-tests] [--skip-mcp] [--dry-run]');
      process.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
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

function installDirWithBackup(out, target, { env = process.env, backupLabel = 'plugin', dryRun = false } = {}) {
  const home = env.ORCHESTRA_KIT_HOME || path.join(os.homedir(), '.orchestra-kit');
  let backup = null;
  if (dryRun) return { target, backup: null, dryRun: true };
  if (fs.existsSync(target)) {
    backup = path.join(home, 'backups', `${backupLabel}-${Date.now()}`);
    copyTree(target, backup);
  }
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const stageRoot = path.join(home, 'staging');
  fs.mkdirSync(stageRoot, { recursive: true });
  const stage = path.join(stageRoot, `${backupLabel}-${process.pid}-${Date.now()}`);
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

function runHostCli(program, args, { env = process.env } = {}) {
  const resolved = resolveCommand(program, env);
  if (!resolved) return { ok: false, found: false, status: -1, stdout: '', stderr: `${program} not found on PATH` };
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    for (const a of [resolved, ...args]) {
      if (/["\r\n%]/.test(String(a))) {
        throw new Error(`unsafe argument rejected for .cmd/.bat shim: ${a}`);
      }
    }
    const quoteArg = (a) => (/[\s&|<>^()]/.test(a) ? `"${a}"` : a);
    const line = [quoteArg(resolved), ...args.map(quoteArg)].join(' ');
    const r = spawnSync(env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${line}"`], {
      encoding: 'utf8',
      env,
      windowsHide: true,
      windowsVerbatimArguments: true,
      timeout: 120_000,
    });
    return {
      ok: r.status === 0,
      found: true,
      status: r.status ?? -1,
      stdout: r.stdout || '',
      stderr: r.stderr || (r.error ? r.error.message : ''),
    };
  }
  const r = spawnSync(resolved, args, { encoding: 'utf8', env, windowsHide: true, timeout: 120_000 });
  return {
    ok: r.status === 0,
    found: true,
    status: r.status ?? -1,
    stdout: r.stdout || '',
    stderr: r.stderr || (r.error ? r.error.message : ''),
  };
}

export function packDshTarball(dshOutDir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dshOutDir, 'package.json'), 'utf8'));
  const tgzName = `${pkg.name}-${pkg.version}.tgz`;
  const tgzPath = path.join(path.dirname(dshOutDir), tgzName);
  const stageRoot = path.join(path.dirname(dshOutDir), `.pack-${process.pid}`);
  const pkgStage = path.join(stageRoot, 'package');
  fs.rmSync(stageRoot, { recursive: true, force: true });
  fs.rmSync(tgzPath, { force: true });
  copyTree(dshOutDir, pkgStage);

  const tarBin = process.platform === 'win32' ? 'tar.exe' : 'tar';
  const r = spawnSync(tarBin, ['-czf', tgzPath, '-C', stageRoot, 'package'], { encoding: 'utf8', windowsHide: true });
  fs.rmSync(stageRoot, { recursive: true, force: true });
  if (r.status !== 0 || !fs.existsSync(tgzPath)) {
    throw new Error(`failed to pack DSH tarball: ${r.stderr || r.stdout || `exit ${r.status}`}`);
  }
  return tgzPath;
}

function readPluginMeta(manifestPath, fallbackRoot = ROOT) {
  if (fs.existsSync(manifestPath)) {
    return JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  }
  const rootManifestPath = path.join(fallbackRoot, 'plugin.json');
  if (fs.existsSync(rootManifestPath)) {
    return JSON.parse(fs.readFileSync(rootManifestPath, 'utf8'));
  }
  return { name: 'orchestra-kit', version: '2.5.0' };
}

function pruneOldVersionDirs(parentDir, keepVersion) {
  const pruned = [];
  if (!parentDir || !keepVersion || !fs.existsSync(parentDir)) return pruned;
  try {
    for (const entry of fs.readdirSync(parentDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      if (entry.name === keepVersion) continue;
      if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(entry.name)) continue;
      const oldDir = path.join(parentDir, entry.name);
      fs.rmSync(oldDir, { recursive: true, force: true });
      pruned.push(entry.name);
    }
  } catch {
    // best-effort cleanup
  }
  return pruned;
}

export function installCodex(out, { env = process.env, dryRun = false, skipMcp = false, root = ROOT } = {}) {
  const manifest = readPluginMeta(path.join(out, 'plugin.json'), root);
  const home = env.HOME || env.USERPROFILE || os.homedir();
  const codexHome = env.CODEX_HOME || path.join(home, '.codex');
  const cacheParent = path.join(codexHome, 'plugins', 'cache', 'personal', manifest.name);
  const target = path.join(cacheParent, manifest.version);
  const res = installDirWithBackup(out, target, { env, backupLabel: `codex-${manifest.name}`, dryRun });

  // Also update Codex local `personal` marketplace source so Codex Desktop never rolls cache back
  const syncedSources = [];
  let mcp = { skipped: true };
  let prunedVersions = [];
  if (!dryRun) {
    prunedVersions = pruneOldVersionDirs(cacheParent, manifest.version);
    const sourceCandidates = new Set();
    const mktPath = path.join(home, '.agents', 'plugins', 'marketplace.json');
    if (fs.existsSync(mktPath)) {
      try {
        const mkt = JSON.parse(fs.readFileSync(mktPath, 'utf8'));
        for (const p of Array.isArray(mkt?.plugins) ? mkt.plugins : []) {
          if (p?.name === manifest.name && p?.source?.source === 'local' && typeof p?.source?.path === 'string') {
            sourceCandidates.add(path.resolve(home, p.source.path));
          }
        }
      } catch {
        // ignore malformed marketplace.json
      }
    }
    const defaultLocalSrc = path.join(home, 'plugins', manifest.name);
    if (fs.existsSync(defaultLocalSrc)) sourceCandidates.add(defaultLocalSrc);
    for (const srcDir of sourceCandidates) {
      if (path.resolve(srcDir) === path.resolve(target)) continue;
      const sRes = installDirWithBackup(out, srcDir, { env, backupLabel: `codex-mkt-${manifest.name}`, dryRun: false });
      syncedSources.push(sRes.target);
    }
  }
  if (!dryRun && !skipMcp) {
    const mcpScript = path.join(target, 'lib', 'mcp', 'server.mjs');
    // Best-effort clean re-register of stdio MCP scoped exclusively to codex
    runHostCli('codex', ['mcp', 'remove', 'orchestra-kit'], { env });
    const addRes = runHostCli(
      'codex',
      ['mcp', 'add', 'orchestra-kit', '--env', 'ORCHESTRA_KIT_HOST_SCOPE=codex', '--', 'node', mcpScript, '--host', 'codex', '--auto-panel'],
      { env },
    );
    if (addRes.ok) stopStaleHostPanel('codex', manifest.version, env);
    mcp = {
      registered: addRes.ok,
      found: addRes.found,
      status: addRes.status,
      note: addRes.ok ? 'codex mcp registered' : (addRes.stderr || addRes.stdout).trim().slice(0, 200),
    };
  }
  return {
    host: 'codex',
    ...res,
    ...(syncedSources.length ? { syncedSources } : {}),
    ...(prunedVersions.length ? { prunedVersions } : {}),
    mcp,
  };
}

function materializePluginRoot(dir, absRoot) {
  const posixRoot = absRoot.replace(/\\/g, '/');
  for (const rel of ['.zcode-plugin/plugin.json', '.mcp.json', 'hooks/hooks.json']) {
    const f = path.join(dir, rel);
    if (!fs.existsSync(f)) continue;
    const raw = fs.readFileSync(f, 'utf8');
    if (raw.includes('${CLAUDE_PLUGIN_ROOT}')) {
      fs.writeFileSync(f, raw.replaceAll('${CLAUDE_PLUGIN_ROOT}', posixRoot), 'utf8');
    }
  }
}

function stopStaleHostPanel(hostScope, expectedVersion, env = process.env) {
  try {
    const lock = readHubLock(env, hostScope);
    if (!lock?.pid || !lock.version || lock.version === expectedVersion) return false;
    if (Number(lock.pid) === process.pid) return false;
    try { process.kill(Number(lock.pid), 'SIGTERM'); } catch {}
    try { fs.rmSync(hubLockPath(env, hostScope), { force: true }); } catch {}
    return true;
  } catch {
    return false;
  }
}

function writeJsonAtomicSimple(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, filePath);
  } catch {
    fs.writeFileSync(filePath, fs.readFileSync(tmp));
    fs.rmSync(tmp, { force: true });
  }
}

export function installZcode(out, { env = process.env, dryRun = false, root = ROOT } = {}) {
  const manifest = readPluginMeta(path.join(out, '.zcode-plugin', 'plugin.json'), root);
  const zHome = env.ZCODE_HOME || path.join(os.homedir(), '.zcode');
  const target = path.join(zHome, 'plugin-workspace', manifest.name);
  const res = installDirWithBackup(out, target, { env, backupLabel: `zcode-${manifest.name}`, dryRun });

  // Migrate and sync Zcode caches, installed_plugins.json registry, and local marketplaces across version bumps
  const syncedCaches = [];
  if (!dryRun) {
    const registryPath = path.join(zHome, 'cli', 'plugins', 'installed_plugins.json');
    let registry = null;
    if (fs.existsSync(registryPath)) {
      try {
        registry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      } catch {
        registry = null;
      }
    }

    const marketplaces = new Set();
    const matchedEntries = Array.isArray(registry?.plugins)
      ? registry.plugins.filter((p) => p && p.name === manifest.name)
      : [];
    for (const entry of matchedEntries) {
      marketplaces.add(entry.marketplace || 'orchestra-kit-local');
    }
    const defaultCacheRoot = path.join(zHome, 'cli', 'plugins', 'cache', 'orchestra-kit-local', manifest.name);
    if (marketplaces.size === 0 && fs.existsSync(defaultCacheRoot)) {
      marketplaces.add('orchestra-kit-local');
    }

    let registryDirty = false;
    const prunedVersions = [];
    for (const mkt of marketplaces) {
      const cacheParent = path.join(zHome, 'cli', 'plugins', 'cache', mkt, manifest.name);
      const cacheTarget = path.join(cacheParent, manifest.version);
      const cRes = installDirWithBackup(out, cacheTarget, { env, backupLabel: `zcode-cache-${manifest.name}`, dryRun: false });
      materializePluginRoot(cacheTarget, cacheTarget);
      syncedCaches.push(cRes.target);
      prunedVersions.push(...pruneOldVersionDirs(cacheParent, manifest.version));

      for (const entry of matchedEntries) {
        if ((entry.marketplace || 'orchestra-kit-local') === mkt) {
          entry.version = manifest.version;
          entry.installPath = cacheTarget;
          entry.updatedAt = new Date().toISOString();
          registryDirty = true;
        }
      }

      const mktRoot = path.join(zHome, 'cli', 'plugins', 'marketplaces', mkt);
      const mktPluginSubdir = path.join(mktRoot, 'plugins', manifest.name);
      if (fs.existsSync(mktPluginSubdir)) {
        const mRes = installDirWithBackup(out, mktPluginSubdir, { env, backupLabel: `zcode-mkt-${manifest.name}`, dryRun: false });
        syncedCaches.push(mRes.target);
      } else if (fs.existsSync(path.join(mktRoot, '.zcode-plugin'))) {
        const mRes = installDirWithBackup(out, mktRoot, { env, backupLabel: `zcode-mkt-${manifest.name}`, dryRun: false });
        syncedCaches.push(mRes.target);
      }

      const mktManifestPath = path.join(mktRoot, 'marketplace.json');
      if (fs.existsSync(mktManifestPath)) {
        try {
          const mktJson = JSON.parse(fs.readFileSync(mktManifestPath, 'utf8'));
          if (Array.isArray(mktJson?.plugins)) {
            let mktDirty = false;
            for (const mp of mktJson.plugins) {
              if (mp && mp.name === manifest.name && mp.version !== manifest.version) {
                mp.version = manifest.version;
                mktDirty = true;
              }
            }
            if (mktDirty) writeJsonAtomicSimple(mktManifestPath, mktJson);
          }
        } catch {
          // ignore malformed marketplace.json
        }
      }
    }

    if (registryDirty && registry) {
      writeJsonAtomicSimple(registryPath, registry);
    }
    stopStaleHostPanel('zcode', manifest.version, env);
    return { host: 'zcode', ...res, ...(syncedCaches.length ? { syncedCaches } : {}), ...(prunedVersions.length ? { prunedVersions } : {}) };
  }
  return { host: 'zcode', ...res, ...(syncedCaches.length ? { syncedCaches } : {}) };
}

function prepareDshShimEnv(env = process.env) {
  if (resolveCommand('pnpm', env)) return { env, cleanup: () => {} };
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  let pnpmJs = '';
  for (const dir of dirs) {
    for (const rel of [
      path.join('..', '..', 'primary-runtime', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs'),
      path.join('..', 'dependencies', 'pnpm', 'bin', 'pnpm.cjs'),
      path.join('node_modules', 'pnpm', 'bin', 'pnpm.cjs'),
    ]) {
      const candidate = path.resolve(dir, rel);
      if (fs.existsSync(candidate)) {
        pnpmJs = candidate;
        break;
      }
    }
    if (pnpmJs) break;
  }
  const corepack = !pnpmJs ? resolveCommand('corepack', env) : null;
  if (!pnpmJs && !corepack) return { env, cleanup: () => {} };

  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-pnpm-shim-'));
  const shimCmd = pnpmJs
    ? `@echo off\r\n"${process.execPath}" "${pnpmJs}" %*\r\n`
    : `@echo off\r\n"${corepack}" pnpm %*\r\n`;
  fs.writeFileSync(path.join(shimDir, 'pnpm.cmd'), shimCmd, 'utf8');
  const curPath = env.PATH || env.Path || '';
  const merged = curPath ? `${shimDir}${path.delimiter}${curPath}` : shimDir;
  return {
    env: { ...env, PATH: merged, Path: merged },
    cleanup: () => fs.rmSync(shimDir, { recursive: true, force: true }),
  };
}

export function installDsh(out, { env = process.env, dshProfiles = ['desktop', 'web'], dryRun = false, root = ROOT } = {}) {
  const tgzPath = dryRun ? path.join(path.dirname(out), 'dsh-plugin-orchestra-kit.tgz') : packDshTarball(out);
  const shim = dryRun ? { env, cleanup: () => {} } : prepareDshShimEnv(env);
  const profileResults = [];
  try {
    for (const profile of dshProfiles) {
      if (dryRun) {
        profileResults.push({ profile, dryRun: true, tgzPath });
        continue;
      }
      const spec = `file:${tgzPath.replace(/\\/g, '/')}`;
      if (profile !== 'desktop') {
        runHostCli('dsh', ['plugin', '--profile', profile, 'remove', 'dsh-plugin-orchestra-kit'], { env: shim.env });
      }
      const r = runHostCli('dsh', ['plugin', '--profile', profile, 'add', spec], { env: shim.env });
      const tail = (r.stdout || r.stderr).trim().split(/\r?\n/).slice(-6);
      const managedByDesktopApp = !r.ok && /managed exclusively by the Electron application/i.test(tail.join('\n'));
      profileResults.push({
        profile,
        ok: r.ok,
        found: r.found,
        status: r.status,
        ...(managedByDesktopApp ? { managedByDesktopApp: true, manualImportTarball: tgzPath } : {}),
        output: tail,
      });
    }
  } finally {
    shim.cleanup();
  }
  const dshManifest = readPluginMeta(path.join(out, 'package.json'), root);
  if (!dryRun && dshManifest?.version) stopStaleHostPanel('dsh', dshManifest.version, env);
  return { host: 'dsh', ...(dryRun ? { dryRun: true } : {}), tgzPath, profiles: profileResults };
}

export function installForHost({
  root = ROOT,
  host = 'all',
  dshProfiles = ['desktop', 'web'],
  skipBuild = false,
  skipTests = true,
  skipMcp = false,
  dryRun = false,
  force = false,
  env = process.env,
} = {}) {
  const resolvedRoot = path.resolve(root);
  const hosts = resolveTargets(host);
  if (!skipBuild && !dryRun) {
    build({ root: resolvedRoot, target: hosts.join(','), skipTests });
  }
  const results = [];
  for (const h of hosts) {
    const out = defaultTargetOut(resolvedRoot, h);
    if (h === 'antigravity') {
      if (dryRun) results.push({ host: 'antigravity', target: path.join(os.homedir(), '.gemini', 'config', 'plugins', 'orchestra-kit'), dryRun: true });
      else results.push({ host: 'antigravity', ...installBundle(out, { force, env }) });
    } else if (h === 'codex') {
      results.push(installCodex(out, { env, dryRun, skipMcp, root: resolvedRoot }));
    } else if (h === 'zcode') {
      results.push(installZcode(out, { env, dryRun, root: resolvedRoot }));
    } else if (h === 'dsh') {
      results.push(installDsh(out, { env, dshProfiles, dryRun, root: resolvedRoot }));
    }
  }
  let memorySync = null;
  if (!dryRun && env.ORCHESTRA_KIT_NO_MEMORY_SYNC !== '1') {
    const existingSync = loadSyncConfig(env);
    if (!existingSync.exists || existingSync.config.mode === 'unconfigured') {
      const ghReady = checkGhAvailable(env);
      const initSync = setupSync({ env, localOnly: true, repoName: DEFAULT_SYNC_REPO });
      memorySync = {
        initialized: initSync.ok,
        mode: initSync.mode,
        repoName: DEFAULT_SYNC_REPO,
        ghAuthenticated: ghReady,
        nextStep: ghReady
          ? `node skills/team-memory/scripts/memory-sync.mjs setup --create-private --repo ${DEFAULT_SYNC_REPO}`
          : `gh auth login && node skills/team-memory/scripts/memory-sync.mjs setup --create-private --repo ${DEFAULT_SYNC_REPO}`,
      };
    } else {
      memorySync = {
        initialized: true,
        mode: existingSync.config.mode,
        repoName: existingSync.config.repoName,
        syncRole: existingSync.config.syncRole,
        deviceId: existingSync.config.deviceId,
      };
    }
  }
  return { ok: true, results, ...(memorySync ? { memorySync } : {}) };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  try {
    console.log(JSON.stringify(installForHost(parseArgs(process.argv.slice(2))), null, 2));
  } catch (e) {
    console.error(e.message);
    process.exitCode = 1;
  }
}
