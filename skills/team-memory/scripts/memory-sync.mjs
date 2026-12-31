#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// memory-sync.mjs - Multi-directional GitHub sync engine for Orchestra Kit shared memory
// (~/.agents/memory <-> private GitHub repo UniversalMemory-OrchestraKitCreated).
// Zero third-party dependencies.

import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  TYPES,
  containsSecret,
  initMemoryStore,
  rebuildIndex,
  redactSecrets,
  resolveStateDir,
  resolveStoreDir,
} from './team-memory.mjs';
import { validateGitHubSyncTarget } from '../../../lib/dispatch-hub/github-device-auth.mjs';

export const DEFAULT_SYNC_REPO = 'UniversalMemory-OrchestraKitCreated';
export const SYNC_CONFIG_FILE = 'memory-sync.json';
export const SYNC_REPORT_FILE = 'memory-sync-last.json';
export const SYNC_BUG_STATE_FILE = 'memory-sync-bug-last.json';
export const PROMOTED_HASHES_FILE = '.orchestra-promoted-hashes.json';
const SYNC_LOCK_FILE = '.sync.lock';
const WRITE_LOCK_FILE = '.write.lock';
const DEBOUNCE_MARKER_FILE = 'memory-sync-push.marker';
const GIT_AUTHOR_ARGS = ['-c', 'user.name=orchestra-kit', '-c', 'user.email=memory@orchestra-kit.local'];
const DEFAULT_BUG_COOLDOWN_MS = 15 * 60 * 1000;

const GITIGNORE_ENTRIES = [
  '.write.lock',
  '.sync.lock',
  '*.tmp',
  '*.bak',
  '.DS_Store',
  'Thumbs.db',
];

const DEFAULT_SYNC_CONFIG = {
  version: 1,
  mode: 'unconfigured',
  repoName: DEFAULT_SYNC_REPO,
  remoteUrl: '',
  branch: 'main',
  deviceId: '',
  syncRole: 'primary',
  debounceSec: 30,
  intervalMin: 15,
  lastSyncAt: null,
  lastStatus: 'unconfigured',
  lastError: '',
  pendingCommits: 0,
  verifiedLogin: '',
  verifiedOwner: '',
  verifiedRepoId: null,
  verifiedSlug: '',
  verifiedAt: null,
  authMethod: '',
};

function sanitizeDeviceId(raw) {
  const s = String(raw || '').toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  if (/^[a-z0-9][a-z0-9-]{2,23}$/.test(s)) return s;
  return '';
}

export function generateDeviceId(env = process.env) {
  if (env?.ORCHESTRA_KIT_DEVICE_ID) {
    const custom = sanitizeDeviceId(env.ORCHESTRA_KIT_DEVICE_ID);
    if (custom) return custom;
  }
  const osTag = process.platform === 'win32' ? 'win' : process.platform === 'darwin' ? 'mac' : 'lnx';
  const hostShort = String(os.hostname() || 'host').toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 8) || 'host';
  const suffix = randomBytes(2).toString('hex');
  return sanitizeDeviceId(`${osTag}-${hostShort}-${suffix}`) || `${osTag}-${suffix}`;
}

export function syncConfigPath(env = process.env) {
  return path.join(resolveStateDir(env), SYNC_CONFIG_FILE);
}

function writeJsonAtomic(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, fs.readFileSync(tmp));
    fs.rmSync(tmp, { force: true });
  }
}

export function stripUrlCredentials(rawUrl) {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  try {
    if (/^https?:\/\//i.test(s)) {
      const u = new URL(s);
      u.username = '';
      u.password = '';
      return u.toString();
    }
  } catch {
    // non-URL remote path
  }
  return s;
}

export function loadSyncConfig(env = process.env) {
  const file = syncConfigPath(env);
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const mode = ['unconfigured', 'local-only', 'github'].includes(String(raw.mode))
      ? String(raw.mode)
      : DEFAULT_SYNC_CONFIG.mode;
    const syncRole = raw.syncRole === 'replica' ? 'replica' : 'primary';
    return {
      file,
      exists: true,
      config: {
        ...DEFAULT_SYNC_CONFIG,
        ...raw,
        mode,
        syncRole,
        repoName: String(raw.repoName || DEFAULT_SYNC_REPO).trim() || DEFAULT_SYNC_REPO,
        remoteUrl: stripUrlCredentials(raw.remoteUrl),
        branch: String(raw.branch || 'main').trim() || 'main',
        deviceId: sanitizeDeviceId(raw.deviceId),
        debounceSec: Number.isFinite(Number(raw.debounceSec)) ? Math.max(0, Number(raw.debounceSec)) : 30,
        intervalMin: Number.isFinite(Number(raw.intervalMin)) ? Math.max(1, Number(raw.intervalMin)) : 15,
        pendingCommits: Number.isFinite(Number(raw.pendingCommits)) ? Math.max(0, Number(raw.pendingCommits)) : 0,
        lastError: String(raw.lastError || ''),
        verifiedLogin: String(raw.verifiedLogin || ''),
        verifiedOwner: String(raw.verifiedOwner || ''),
        verifiedRepoId: raw.verifiedRepoId != null && Number.isFinite(Number(raw.verifiedRepoId)) ? Number(raw.verifiedRepoId) : null,
        verifiedSlug: String(raw.verifiedSlug || ''),
        verifiedAt: raw.verifiedAt ? String(raw.verifiedAt) : null,
        authMethod: String(raw.authMethod || ''),
      },
    };
  } catch {
    return { file, exists: false, config: { ...DEFAULT_SYNC_CONFIG } };
  }
}

export function saveSyncConfig(nextConfig, env = process.env) {
  const file = syncConfigPath(env);
  const clean = {
    ...DEFAULT_SYNC_CONFIG,
    ...nextConfig,
    remoteUrl: stripUrlCredentials(nextConfig?.remoteUrl),
    deviceId: sanitizeDeviceId(nextConfig?.deviceId),
  };
  writeJsonAtomic(file, clean);
  return { file, config: clean };
}

export function ensureDeviceId(env = process.env) {
  const loaded = loadSyncConfig(env);
  if (loaded.config.deviceId) return loaded.config.deviceId;
  if (!loaded.exists) return '';
  const deviceId = generateDeviceId(env);
  saveSyncConfig({ ...loaded.config, deviceId }, env);
  return deviceId;
}

export function ensureGitIgnore(storeDir) {
  fs.mkdirSync(storeDir, { recursive: true });
  const giPath = path.join(storeDir, '.gitignore');
  const existing = fs.existsSync(giPath) ? fs.readFileSync(giPath, 'utf8') : '';
  const lines = new Set(existing.split(/\r?\n/).map((l) => l.trim()).filter(Boolean));
  let changed = !fs.existsSync(giPath);
  for (const entry of GITIGNORE_ENTRIES) {
    if (!lines.has(entry)) {
      lines.add(entry);
      changed = true;
    }
  }
  if (changed) {
    fs.writeFileSync(giPath, `${[...lines].join('\n')}\n`, 'utf8');
  }
  return giPath;
}

function acquireFileLock(lockFile, { staleMs = 90_000, now = () => Date.now() } = {}) {
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(lockFile, 'wx');
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: now() }), 'utf8');
      fs.closeSync(fd);
      return { lockFile };
    } catch (err) {
      if (err?.code !== 'EEXIST') return null;
      try {
        const st = fs.statSync(lockFile);
        if (now() - st.mtimeMs > staleMs) {
          fs.rmSync(lockFile, { force: true });
          continue;
        }
      } catch {
        continue;
      }
      return null;
    }
  }
  return null;
}

function releaseFileLock(lock) {
  if (!lock?.lockFile) return;
  try {
    fs.rmSync(lock.lockFile, { force: true });
  } catch {
    // ignore cleanup error
  }
}

export function withGitAskPass(token, fn, env = process.env) {
  const cleanToken = String(token || '').trim();
  if (!cleanToken) {
    return fn({ ...env, GIT_TERMINAL_PROMPT: '0' });
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'orchestra-askpass-'));
  const scriptPath = process.platform === 'win32'
    ? path.join(tmpDir, 'askpass.cmd')
    : path.join(tmpDir, 'askpass.sh');
  if (process.platform === 'win32') {
    fs.writeFileSync(
      scriptPath,
      '@echo off\r\necho %1 | findstr /i "username" >nul && (echo x-access-token) || (echo %ORCHESTRA_SYNC_TOKEN%)\r\n',
      'utf8',
    );
  } else {
    fs.writeFileSync(
      scriptPath,
      '#!/bin/sh\ncase "$1" in *Username*|*username*) echo x-access-token ;; *) echo "$ORCHESTRA_SYNC_TOKEN" ;; esac\n',
      { encoding: 'utf8', mode: 0o700 },
    );
  }
  try {
    return fn({
      ...env,
      GIT_ASKPASS: scriptPath,
      GIT_TERMINAL_PROMPT: '0',
      ORCHESTRA_SYNC_TOKEN: cleanToken,
    });
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore temp cleanup failure
    }
  }
}

export function resolveBinary(name, env = process.env) {
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const isWin = process.platform === 'win32';
  const exts = isWin
    ? [...String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean), '']
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // continue searching
      }
    }
  }
  const fallbacks = isWin
    ? (name === 'gh'
        ? [
            'C:\\Program Files\\GitHub CLI\\gh.exe',
            'C:\\Program Files (x86)\\GitHub CLI\\gh.exe',
            env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'GitHub CLI', 'gh.exe') : '',
          ]
        : name === 'git'
          ? [
              'C:\\Program Files\\Git\\cmd\\git.exe',
              'C:\\Program Files\\Git\\bin\\git.exe',
              'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
            ]
          : [])
    : (name === 'gh'
        ? ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']
        : name === 'git'
          ? ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git']
          : []);
  for (const candidate of fallbacks) {
    if (!candidate) continue;
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // continue searching
    }
  }
  return name;
}

export function normalizeRemoteUrl(remoteUrl) {
  const clean = stripUrlCredentials(remoteUrl).trim();
  if (!clean) return '';
  const ghHttps = /^(https?:\/\/github\.com\/[^/\s]+\/[^/\s]+?)(?:\.git)?\/?$/i.exec(clean);
  if (ghHttps) return `${ghHttps[1]}.git`;
  return clean;
}

const TRANSIENT_NET_RE = /ETIMEDOUT|timed out|schannel|SSL\/TLS|Connection reset|Failed to connect|Could not resolve|low speed limit|RPC failed/i;

function formatGitError(res, timeoutMs = 60_000, fallback = 'git command failed') {
  if (res?.timedOut || res?.signal === 'SIGTERM' || /ETIMEDOUT|timed out/i.test(String(res?.error || ''))) {
    return `Git network operation timed out after ${Math.round(timeoutMs / 1000)}s — check GitHub network/proxy and retry`;
  }
  return String(res?.stderr || res?.error || fallback).trim() || fallback;
}

function runGit(args, { cwd, env = process.env, timeoutMs = 60_000 } = {}) {
  const gitBin = resolveBinary('git', env);
  const res = spawnSync(gitBin, args, {
    cwd,
    env: { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' },
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  const errMsg = res.error?.message || '';
  const timedOut = res.error?.code === 'ETIMEDOUT' || res.signal === 'SIGTERM' || /ETIMEDOUT/i.test(errMsg);
  return {
    ok: res.status === 0,
    status: res.status ?? 1,
    signal: res.signal || '',
    timedOut,
    stdout: String(res.stdout || ''),
    stderr: String(res.stderr || ''),
    error: errMsg,
  };
}

function runGitNetwork(args, { cwd, env = process.env, timeoutMs = 60_000, remoteUrl = '' } = {}) {
  const netArgs = remoteUrl && !isLocalRemote(remoteUrl)
    ? ['-c', 'http.lowSpeedLimit=1000', '-c', 'http.lowSpeedTime=25', ...args]
    : args;
  let res = runGit(netArgs, { cwd, env, timeoutMs });
  if (!res.ok && (res.timedOut || TRANSIENT_NET_RE.test(`${res.stderr} ${res.error}`))) {
    res = runGit(netArgs, { cwd, env, timeoutMs });
  }
  return res;
}

function resolveNetTimeoutMs(env, fallback) {
  const raw = Number(env?.ORCHESTRA_MEMORY_SYNC_TIMEOUT_MS);
  return Number.isFinite(raw) && raw >= 1000 ? Math.min(Math.trunc(raw), 180_000) : fallback;
}

function parseGitHubRepoSlug(remoteUrl) {
  const s = String(remoteUrl || '').trim();
  if (!s || /[\\?#\s]/.test(s)) return '';
  if (/^https:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com' || u.port !== '' || u.search || u.hash) {
        return '';
      }
      const m = /^\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(u.pathname);
      if (m && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(m[1]) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(m[2])) {
        return `${m[1]}/${m[2]}`;
      }
    } catch {
      return '';
    }
    return '';
  }
  const ssh = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(s);
  if (ssh && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(ssh[1]) && /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(ssh[2])) {
    return `${ssh[1]}/${ssh[2]}`;
  }
  return '';
}

function isLocalRemote(remoteUrl) {
  const s = String(remoteUrl || '').trim();
  if (!s) return false;
  if (/^\/\//.test(s) || /^\\\\/.test(s)) return false;
  if (/^file:\/\//i.test(s)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (s.startsWith('/') || s.startsWith('./') || s.startsWith('../')) return true;
  return false;
}

function nonInteractiveEnv(env = process.env) {
  return { ...env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
}

export function checkGhAvailable(env = process.env) {
  const ghBin = resolveBinary('gh', env);
  const res = spawnSync(ghBin, ['auth', 'status'], {
    env: nonInteractiveEnv(env),
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });
  return res.status === 0;
}

export function verifyPrivateRemote(remoteUrl, {
  env = process.env,
  allowPublic = false,
  allowLocalRemote = true,
  checkRunner = null,
  gitProbe = null,
} = {}) {
  const raw = String(remoteUrl || '').trim();
  if (!raw) return { ok: false, reason: 'missing-remote' };
  const targetCheck = validateGitHubSyncTarget({ remoteUrl: raw, allowLocalRemote });
  if (!targetCheck.ok) {
    return {
      ok: false,
      isPrivate: null,
      reason: targetCheck.reason,
      error: targetCheck.error,
      remoteUrl: stripUrlCredentials(raw),
    };
  }
  if (targetCheck.mode === 'local') {
    return { ok: true, isPrivate: true, kind: 'local', remoteUrl: targetCheck.remoteUrl };
  }
  const clean = targetCheck.remoteUrl;
  const slug = targetCheck.slug;
  if (allowPublic) {
    return { ok: true, isPrivate: null, kind: 'github', slug, remoteUrl: clean };
  }
  if (typeof checkRunner === 'function') {
    const res = checkRunner(slug, clean);
    if (res?.isPrivate === false) {
      return { ok: false, isPrivate: false, slug, reason: 'public-repo-rejected', remoteUrl: clean };
    }
    return { ok: true, isPrivate: Boolean(res?.isPrivate), kind: 'github', slug, remoteUrl: clean };
  }
  if (typeof gitProbe === 'function') {
    const probed = gitProbe(clean, slug);
    if (probed?.anonOk === true) {
      return { ok: false, isPrivate: false, slug, reason: 'public-repo-rejected', remoteUrl: clean };
    }
    if (probed?.authOk === true) {
      return { ok: true, isPrivate: true, kind: 'github', slug, via: 'git-probe', remoteUrl: clean };
    }
    return {
      ok: false,
      isPrivate: null,
      slug,
      reason: 'remote-unreachable',
      error: String(probed?.error || 'cannot reach remote repository').trim(),
      remoteUrl: clean,
    };
  }
  const ghBin = resolveBinary('gh', env);
  const ghRes = spawnSync(ghBin, ['repo', 'view', slug, '--json', 'isPrivate,owner,viewerPermission'], {
    env: nonInteractiveEnv(env),
    encoding: 'utf8',
    timeout: 25_000,
    windowsHide: true,
  });
  if (ghRes.status === 0) {
    try {
      const parsed = JSON.parse(String(ghRes.stdout || '{}'));
      if (parsed.isPrivate === false) {
        return { ok: false, isPrivate: false, slug, reason: 'public-repo-rejected', remoteUrl: clean };
      }
      const vp = String(parsed.viewerPermission || '').toUpperCase();
      if (!['ADMIN', 'MAINTAIN', 'WRITE'].includes(vp)) {
        return {
          ok: false,
          isPrivate: parsed.isPrivate === true,
          slug,
          reason: 'push-permission-required',
          error: `Write (push) permission is required on ${slug} (current: ${vp || 'UNKNOWN'})`,
          remoteUrl: clean,
        };
      }
      if (parsed.isPrivate === true) {
        return { ok: true, isPrivate: true, kind: 'github', slug, owner: parsed.owner?.login || '', remoteUrl: clean };
      }
    } catch {
      // fall through to git probe
    }
  }
  // Tier 2 fallback when gh CLI is unavailable/timed out: probe via git ls-remote
  const gitBin = resolveBinary('git', env);
  const httpsProbeUrl = `https://github.com/${slug}.git`;
  const anonEnv = {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_ASKPASS: '',
  };
  const anonRes = spawnSync(
    gitBin,
    ['-c', 'credential.helper=', '-c', 'credential.interactive=never', 'ls-remote', httpsProbeUrl],
    { env: anonEnv, encoding: 'utf8', timeout: 20_000, windowsHide: true },
  );
  if (anonRes.status === 0) {
    return { ok: false, isPrivate: false, slug, reason: 'public-repo-rejected', remoteUrl: clean };
  }
  const authRes = withGitAskPass(env.SHARED_MEMORY_GIT_TOKEN || '', (gitEnv) => spawnSync(
    gitBin,
    ['ls-remote', clean],
    { env: gitEnv, encoding: 'utf8', timeout: 25_000, windowsHide: true },
  ), env);
  if (authRes.status === 0) {
    return { ok: true, isPrivate: true, kind: 'github', slug, via: 'git-probe', remoteUrl: clean };
  }
  return {
    ok: false,
    isPrivate: null,
    slug,
    reason: 'remote-unreachable',
    error: String(authRes.stderr || authRes.error?.message || ghRes.stderr || ghRes.error?.message || 'cannot reach remote repository').trim(),
    remoteUrl: clean,
  };
}

export function scanStoreForSecrets(storeDir, relPaths = []) {
  const flagged = [];
  for (const rel of relPaths) {
    const safeRel = String(rel || '').trim();
    if (!safeRel || !/\.(?:md|markdown|txt|json|jsonl|yml|yaml)$/i.test(safeRel)) continue;
    const abs = path.join(storeDir, safeRel);
    if (!fs.existsSync(abs)) continue;
    try {
      const st = fs.statSync(abs);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
      const content = fs.readFileSync(abs, 'utf8');
      if (containsSecret(content)) flagged.push(safeRel.replace(/\\/g, '/'));
    } catch {
      // ignore unreadable transient file
    }
  }
  return { ok: flagged.length === 0, files: flagged };
}

export function listConflictFiles(memoryDir) {
  const out = [];
  if (!memoryDir || !fs.existsSync(memoryDir)) return out;
  for (const type of TYPES) {
    const dir = path.join(memoryDir, type);
    if (!fs.existsSync(dir)) continue;
    try {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        if (e.isFile() && /\.conflict-[^/\\]+\.md$/i.test(e.name)) {
          out.push(`${type}/${e.name}`);
        }
      }
    } catch {
      // ignore unreadable dir
    }
  }
  return out.sort();
}

export function hashMemoryContent(text) {
  return createHash('sha256').update(String(text || '').replace(/\r\n/g, '\n').trim(), 'utf8').digest('hex').slice(0, 16);
}

export function loadPromotedHashes(storeDir) {
  const file = path.join(storeDir, PROMOTED_HASHES_FILE);
  try {
    const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
    return new Set(Array.isArray(arr) ? arr.filter((x) => typeof x === 'string' && x) : []);
  } catch {
    return new Set();
  }
}

export function recordPromotedHash(storeDir, hash) {
  if (!hash) return;
  const set = loadPromotedHashes(storeDir);
  if (set.has(hash)) return;
  set.add(hash);
  const sorted = [...set].sort();
  if (sorted.length > 2000) sorted.splice(0, sorted.length - 2000);
  writeJsonAtomic(path.join(storeDir, PROMOTED_HASHES_FILE), sorted);
}

function mergeHashArrays(textA, textB) {
  const set = new Set();
  for (const raw of [textA, textB]) {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        for (const item of arr) {
          if (typeof item === 'string' && item) set.add(item);
        }
      }
    } catch {
      // skip malformed side
    }
  }
  return `${JSON.stringify([...set].sort(), null, 2)}\n`;
}

function countPendingCommits(storeDir, branch, env) {
  if (!fs.existsSync(path.join(storeDir, '.git'))) return 0;
  const ahead = runGit(['rev-list', '--count', `origin/${branch}..HEAD`], { cwd: storeDir, env, timeoutMs: 4000 });
  const dirty = runGit(['status', '--porcelain'], { cwd: storeDir, env, timeoutMs: 4000 });
  const aheadNum = ahead.ok ? Number.parseInt(ahead.stdout.trim(), 10) || 0 : 0;
  const dirtyLines = dirty.ok ? dirty.stdout.split(/\r?\n/).filter(Boolean).length : 0;
  return aheadNum + (dirtyLines > 0 ? 1 : 0);
}

export function syncReportPath(env = process.env) {
  return path.join(resolveStateDir(env), 'telemetry', SYNC_REPORT_FILE);
}

function syncBugStatePath(env = process.env) {
  return path.join(resolveStateDir(env), 'telemetry', SYNC_BUG_STATE_FILE);
}

export function loadLastSyncReport(env = process.env) {
  try {
    const raw = JSON.parse(fs.readFileSync(syncReportPath(env), 'utf8'));
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    return null;
  }
}

function saveLastSyncReport(report, env = process.env) {
  try {
    writeJsonAtomic(syncReportPath(env), report);
  } catch {
    // non-fatal receipt persistence failure
  }
}

export function categorizeMemoryPath(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!norm) return { category: 'other', type: 'other' };
  const slash = norm.indexOf('/');
  const head = slash === -1 ? norm : norm.slice(0, slash);
  if (TYPES.includes(head)) return { category: 'curated', type: head };
  if (head === 'episodes') return { category: 'episodes', type: 'episodes' };
  if (head === 'inbox') return { category: 'inbox', type: 'inbox' };
  if (norm === 'MEMORY.md') return { category: 'index', type: 'index' };
  if (head === 'archive') return { category: 'archive', type: 'archive' };
  return { category: 'other', type: 'other' };
}

export function parseNameStatus(stdout, { limit = 60 } = {}) {
  const out = [];
  const seen = new Set();
  for (const rawLine of String(stdout || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const parts = line.split('\t');
    const codeRaw = String(parts[0] || '').trim().toUpperCase();
    const status = codeRaw.startsWith('A') ? 'A'
      : codeRaw.startsWith('D') ? 'D'
        : codeRaw.startsWith('R') ? 'R'
          : 'M';
    const filePath = String(parts[status === 'R' && parts[2] ? 2 : 1] || '').replace(/\\/g, '/').trim();
    if (!filePath || seen.has(filePath)) continue;
    seen.add(filePath);
    const meta = categorizeMemoryPath(filePath);
    out.push({ status, path: filePath, category: meta.category, type: meta.type });
    if (out.length >= limit) break;
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function summarizeFileChanges(files = []) {
  const list = Array.isArray(files) ? files : [];
  const byCategory = { curated: 0, episodes: 0, inbox: 0, index: 0, archive: 0, other: 0 };
  let added = 0;
  let modified = 0;
  let deleted = 0;
  for (const f of list) {
    if (f.status === 'A') added += 1;
    else if (f.status === 'D') deleted += 1;
    else modified += 1;
    const cat = byCategory[f.category] != null ? f.category : 'other';
    byCategory[cat] += 1;
  }
  return { total: list.length, added, modified, deleted, byCategory, files: list };
}

function readHeadHash(storeDir, ref, env) {
  const res = runGit(['rev-parse', '--verify', ref], { cwd: storeDir, env, timeoutMs: 5000 });
  return res.ok ? res.stdout.trim() : '';
}

function listTreeAsAdded(storeDir, ref, env, limit = 50) {
  const res = runGit(['ls-tree', '-r', '--name-only', ref], { cwd: storeDir, env, timeoutMs: 8000 });
  if (!res.ok) return [];
  const out = [];
  for (const rawLine of res.stdout.split(/\r?\n/)) {
    const filePath = rawLine.trim().replace(/\\/g, '/');
    if (!filePath) continue;
    const meta = categorizeMemoryPath(filePath);
    out.push({ status: 'A', path: filePath, category: meta.category, type: meta.type });
    if (out.length >= limit) break;
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

export function auditSyncResult({
  action = 'sync',
  storeDir = null,
  env = process.env,
  cfg = null,
  pullRes = null,
  pushRes = null,
  conflicts = [],
  pendingCommits = 0,
  headHash = '',
  remoteHeadHash = '',
} = {}) {
  const sDir = storeDir ? path.resolve(storeDir) : resolveStoreDir(null, env);
  const branch = cfg?.branch || 'main';
  const mode = cfg?.mode || 'unconfigured';
  const checks = [];

  // 1. Pull integrity
  if (action === 'push') {
    checks.push({ id: 'pull_integrity', label: '拉取校验', ok: true, warn: false, detail: '仅推送模式，跳过拉取' });
  } else {
    const pullOk = pullRes?.ok !== false;
    const pullCount = Number(pullRes?.pulled?.total || 0);
    checks.push({
      id: 'pull_integrity',
      label: '拉取校验',
      ok: pullOk,
      warn: false,
      detail: pullOk
        ? (pullCount > 0 ? `已拉取 ${pullCount} 个文件` : '远端无新变更')
        : redactSecrets(String(pullRes?.error || 'pull failed')).slice(0, 180),
    });
  }

  // 2. Secret guard
  const blocked = pushRes?.blocked === 'secret';
  const blockedFiles = Array.isArray(pushRes?.files) ? pushRes.files : [];
  checks.push({
    id: 'secret_guard',
    label: '密钥安全扫描',
    ok: !blocked,
    warn: false,
    detail: blocked
      ? `拦截疑似密钥文件: ${blockedFiles.join(', ') || 'unknown'}`
      : '0 疑似密钥风险',
  });

  // 3. Push delivery
  if (action === 'pull') {
    checks.push({ id: 'push_delivery', label: '推送一致性', ok: true, warn: false, detail: '仅拉取模式，跳过推送' });
  } else {
    const pushOk = pushRes?.ok !== false;
    const isGitHubMode = mode === 'github';
    const hashMismatch = Boolean(isGitHubMode && pushOk && headHash && remoteHeadHash && headHash !== remoteHeadHash);
    const pendingFail = Boolean(isGitHubMode && pushOk && pendingCommits > 0);
    const ok = pushOk && !hashMismatch && !pendingFail;
    let detail;
    if (!pushOk) {
      detail = redactSecrets(String(pushRes?.error || (blocked ? 'blocked by secret scan' : 'push failed'))).slice(0, 180);
    } else if (hashMismatch) {
      detail = `HEAD (${headHash.slice(0, 7)}) != origin/${branch} (${remoteHeadHash.slice(0, 7)})`;
    } else if (pendingFail) {
      detail = `仍有 ${pendingCommits} 个待推送提交`;
    } else if (headHash) {
      detail = `HEAD (${headHash.slice(0, 7)}) == origin/${branch}, 待推送 0`;
    } else {
      detail = '本地与远端一致';
    }
    checks.push({ id: 'push_delivery', label: '推送一致性', ok, warn: false, detail });
  }

  // 4. Clean state (no unresolved git conflicts, MEMORY.md readable, conflict forks warn)
  const isGitRepo = fs.existsSync(path.join(sDir, '.git'));
  let unmerged = [];
  if (isGitRepo) {
    const uRes = runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: sDir, env, timeoutMs: 5000 });
    if (uRes.ok) unmerged = uRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  }
  const indexPath = path.join(sDir, 'MEMORY.md');
  let indexOk = false;
  try {
    indexOk = fs.existsSync(indexPath) && fs.statSync(indexPath).size > 0;
  } catch {
    indexOk = false;
  }
  const forkList = Array.isArray(conflicts) ? conflicts : listConflictFiles(sDir);
  const cleanOk = unmerged.length === 0 && indexOk;
  const cleanWarn = cleanOk && forkList.length > 0;
  let cleanDetail;
  if (unmerged.length > 0) cleanDetail = `存在未解决 Git 冲突: ${unmerged.join(', ')}`;
  else if (!indexOk) cleanDetail = 'MEMORY.md 缺失或为空';
  else if (forkList.length > 0) cleanDetail = `已生成 ${forkList.length} 个冲突副本待人工核对`;
  else cleanDetail = '无未解决冲突，MEMORY.md 正常';
  checks.push({ id: 'clean_state', label: '仓库洁净度', ok: cleanOk, warn: cleanWarn, detail: cleanDetail });

  const failedChecks = checks.filter((c) => !c.ok).map((c) => c.id);
  const hasWarn = checks.some((c) => c.ok && c.warn);
  const verdict = failedChecks.length > 0 ? 'FAIL' : hasWarn ? 'WARN' : 'PASS';
  const summary = verdict === 'PASS'
    ? `4/4 质控通过（拉取 ${pullRes?.pulled?.total || 0} / 推送 ${pushRes?.pushed?.total || 0}）`
    : verdict === 'WARN'
      ? `质控提醒：${forkList.length} 个冲突副本待核对`
      : `质控失败：${failedChecks.join(', ')}`;

  return {
    verdict,
    checkedAt: new Date().toISOString(),
    checks,
    failedChecks,
    summary,
    bugRecord: null,
  };
}

export function recordSyncFailureBug({ storeDir = null, env = process.env, report = null, qc = null } = {}) {
  if (env?.ORCHESTRA_KIT_NO_BUG_MEMORY === '1') return null;
  if (!qc || qc.verdict !== 'FAIL') return null;
  const sDir = storeDir ? path.resolve(storeDir) : resolveStoreDir(null, env);
  const safeDevice = sanitizeDeviceId(report?.deviceId || loadSyncConfig(env).config.deviceId) || 'local';
  const action = String(report?.action || 'sync');
  const failedIds = Array.isArray(qc.failedChecks) ? qc.failedChecks : [];
  const rawErr = redactSecrets(String(report?.error || qc.summary || 'sync failed')).replace(/\r?\n/g, ' ').trim();
  const sig = createHash('sha256')
    .update(`${action}|${failedIds.join(',')}|${rawErr.slice(0, 200)}`, 'utf8')
    .digest('hex')
    .slice(0, 16);

  const cooldownRaw = Number(env?.ORCHESTRA_SYNC_BUG_COOLDOWN_MS);
  const cooldownMs = Number.isFinite(cooldownRaw) && cooldownRaw >= 0 ? cooldownRaw : DEFAULT_BUG_COOLDOWN_MS;
  const stateFile = syncBugStatePath(env);
  try {
    const prev = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    if (prev && prev.sig === sig && prev.atMs && (Date.now() - Number(prev.atMs)) < cooldownMs) {
      return {
        recorded: false,
        deduped: true,
        file: prev.file || '',
        relFile: prev.relFile || '',
        itemId: prev.itemId || '',
        summary: `已于近期记录相同 BUG（15 分钟内去重）`,
      };
    }
  } catch {
    // no prior dedup state
  }

  try {
    const nowIso = new Date().toISOString();
    const day = nowIso.slice(0, 10);
    const fileName = `sync-qc-${safeDevice}.md`;
    const relFile = `inbox/${day}/${fileName}`;
    const absFile = path.join(sDir, 'inbox', day, fileName);
    fs.mkdirSync(path.dirname(absFile), { recursive: true });

    const existing = fs.existsSync(absFile) ? fs.readFileSync(absFile, 'utf8') : '';
    const entryIndex = (existing.match(/^##\s+time=/gm) || []).length;
    const blockedFiles = Array.isArray(report?.blockedFiles) ? report.blockedFiles : [];
    const lines = [
      `## time=${nowIso} | agent=sync-qc | role=qc-auditor | task=memory-sync-bug | device=${safeDevice}`,
      `- [BUG][memory-sync] 同步质控失败（动作: ${action}, 失败项: ${failedIds.join(', ') || 'unknown'}）`,
      `- 错误反馈: ${rawErr.slice(0, 320)}`,
      `- 仓库/分支: ${report?.repoName || DEFAULT_SYNC_REPO} (${report?.branch || 'main'}) · 设备: ${safeDevice} (${report?.syncRole || 'primary'})`,
      `- 涉及文件: 拉取 ${report?.pulled?.total || 0} / 推送 ${report?.pushed?.total || 0} / 待推送 ${report?.pendingCommits ?? 0}`,
    ];
    if (blockedFiles.length > 0) {
      lines.push(`- 拦截文件名: ${blockedFiles.join(', ')}`);
    }
    const block = `${existing && !existing.endsWith('\n\n') ? (existing.endsWith('\n') ? '\n' : '\n\n') : ''}${lines.join('\n')}\n\n`;
    fs.appendFileSync(absFile, block, 'utf8');

    const itemId = `${relFile}#${entryIndex}`;
    const summary = `[BUG][memory-sync] ${failedIds.join(', ') || 'sync-fail'}: ${rawErr.slice(0, 120)}`;
    writeJsonAtomic(stateFile, { sig, atMs: Date.now(), file: absFile, relFile, itemId, summary });
    return { recorded: true, deduped: false, file: absFile, relFile, itemId, summary };
  } catch {
    return null;
  }
}

function finalizeSyncReceipt({ action, storeDir, env, cfg, pullRes, pushRes, startedAt }) {
  const conflicts = listConflictFiles(storeDir);
  const pendingCommits = cfg?.mode === 'github' && fs.existsSync(path.join(storeDir, '.git'))
    ? countPendingCommits(storeDir, cfg.branch, env)
    : 0;
  const headHash = fs.existsSync(path.join(storeDir, '.git')) ? readHeadHash(storeDir, 'HEAD', env) : '';
  const remoteHeadHash = fs.existsSync(path.join(storeDir, '.git'))
    ? readHeadHash(storeDir, `refs/remotes/origin/${cfg.branch}`, env)
    : '';
  const qc = auditSyncResult({
    action,
    storeDir,
    env,
    cfg,
    pullRes,
    pushRes,
    conflicts,
    pendingCommits,
    headHash,
    remoteHeadHash,
  });
  const errRaw = pullRes?.ok === false
    ? pullRes.error
    : pushRes?.ok === false
      ? (pushRes.error || (pushRes.blocked === 'secret' ? `Secret pattern detected in: ${(pushRes.files || []).join(', ')}` : 'push failed'))
      : '';
  const report = {
    at: new Date().toISOString(),
    action,
    durationMs: Math.max(0, Date.now() - (startedAt || Date.now())),
    ok: qc.verdict !== 'FAIL',
    repoName: cfg?.repoName || DEFAULT_SYNC_REPO,
    branch: cfg?.branch || 'main',
    deviceId: cfg?.deviceId || '',
    syncRole: cfg?.syncRole || 'primary',
    upToDate: Boolean(pushRes?.upToDate || (Number(pullRes?.pulled?.total || 0) === 0 && Number(pushRes?.pushed?.total || 0) === 0 && qc.verdict === 'PASS')),
    commitHash: (pushRes?.commitHash || headHash || '').slice(0, 7),
    pendingCommits,
    conflicts,
    pulled: pullRes?.pulled || summarizeFileChanges([]),
    pulledCommits: Array.isArray(pullRes?.pulledCommits) ? pullRes.pulledCommits : [],
    pushed: pushRes?.pushed || summarizeFileChanges([]),
    blockedFiles: pushRes?.blocked === 'secret' && Array.isArray(pushRes?.files) ? pushRes.files : [],
    error: errRaw ? redactSecrets(String(errRaw)).slice(0, 320) : '',
    qc,
  };
  if (qc.verdict === 'FAIL') {
    const bugRecord = recordSyncFailureBug({ storeDir, env, report, qc });
    qc.bugRecord = bugRecord;
    report.qc = qc;
  }
  saveLastSyncReport(report, env);
  return { report, qc };
}

export function getSyncStatus({ storeDir = null, env = process.env } = {}) {
  const sDir = storeDir ? path.resolve(storeDir) : resolveStoreDir(null, env);
  const { config, exists } = loadSyncConfig(env);
  const conflicts = listConflictFiles(sDir);
  const isGitRepo = fs.existsSync(path.join(sDir, '.git'));
  const pendingCommits = config.mode === 'github' && isGitRepo
    ? countPendingCommits(sDir, config.branch, env)
    : 0;
  let lastStatus = config.lastStatus;
  if (!exists) lastStatus = 'unconfigured';
  else if (config.mode === 'local-only') lastStatus = 'local-only';
  else if (conflicts.length > 0 && lastStatus !== 'blocked-secret') lastStatus = 'conflict';
  else if (pendingCommits > 0 && lastStatus === 'synced') lastStatus = 'pending';

  return {
    configured: exists && config.mode !== 'unconfigured',
    mode: config.mode,
    repoName: config.repoName || DEFAULT_SYNC_REPO,
    remoteUrl: stripUrlCredentials(config.remoteUrl),
    branch: config.branch,
    deviceId: config.deviceId,
    syncRole: config.syncRole,
    isGitRepo,
    lastSyncAt: config.lastSyncAt,
    lastStatus,
    lastError: config.lastError || '',
    pendingCommits,
    conflicts,
    verifiedLogin: config.verifiedLogin || '',
    verifiedOwner: config.verifiedOwner || '',
    verifiedRepoId: config.verifiedRepoId ?? null,
    verifiedSlug: config.verifiedSlug || '',
    verifiedAt: config.verifiedAt || null,
    authMethod: config.authMethod || '',
    lastReport: loadLastSyncReport(env),
  };
}

function resolveCuratedConflictFile(storeDir, relPath, deviceId, env) {
  const normRel = relPath.replace(/\\/g, '/');
  const abs = path.join(storeDir, normRel);
  const ours = runGit(['show', `:2:${normRel}`], { cwd: storeDir, env });
  const theirs = runGit(['show', `:3:${normRel}`], { cwd: storeDir, env });
  const localContent = ours.ok ? ours.stdout : (fs.existsSync(abs) ? fs.readFileSync(abs, 'utf8') : '');
  const remoteContent = theirs.ok ? theirs.stdout : localContent;

  const ts = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
  const ext = path.extname(normRel) || '.md';
  const base = normRel.slice(0, -ext.length);
  const dev = sanitizeDeviceId(deviceId) || 'local';
  const forkRel = `${base}.conflict-${dev}-${ts}${ext}`;
  const forkAbs = path.join(storeDir, forkRel);

  // Keep remote as canonical and preserve local divergent copy alongside it
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, remoteContent, 'utf8');
  if (localContent && localContent.trim() !== remoteContent.trim()) {
    fs.writeFileSync(forkAbs, localContent, 'utf8');
    runGit(['add', forkRel], { cwd: storeDir, env });
  }
  runGit(['add', normRel], { cwd: storeDir, env });
  return forkRel;
}

function resolveRebaseConflicts(storeDir, deviceId, env) {
  const createdForks = [];
  for (let round = 0; round < 10; round += 1) {
    const u = runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: storeDir, env });
    const files = u.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (files.length === 0) {
      const cont = runGit([...GIT_AUTHOR_ARGS, 'rebase', '--continue'], {
        cwd: storeDir,
        env: { ...env, GIT_EDITOR: 'true' },
      });
      if (cont.ok) return { ok: true, forks: createdForks };
      const contMsg = `${cont.stderr || ''}\n${cont.stdout || ''}`;
      if (/no rebase in progress/i.test(contMsg)) {
        return { ok: false, forks: createdForks, error: 'no rebase in progress' };
      }
      if (!/rebase/i.test(contMsg)) {
        return { ok: false, forks: createdForks, error: cont.stderr || cont.stdout };
      }
      continue;
    }

    for (const rel of files) {
      const norm = rel.replace(/\\/g, '/');
      if (norm === 'MEMORY.md') {
        runGit(['checkout', '--ours', '--', 'MEMORY.md'], { cwd: storeDir, env });
        rebuildIndex(storeDir);
        runGit(['add', 'MEMORY.md'], { cwd: storeDir, env });
      } else if (norm === PROMOTED_HASHES_FILE) {
        const a = runGit(['show', `:2:${norm}`], { cwd: storeDir, env });
        const b = runGit(['show', `:3:${norm}`], { cwd: storeDir, env });
        fs.writeFileSync(path.join(storeDir, norm), mergeHashArrays(a.stdout, b.stdout), 'utf8');
        runGit(['add', norm], { cwd: storeDir, env });
      } else if (/^(?:user|feedback|project|reference)\/.+\.md$/i.test(norm)) {
        createdForks.push(resolveCuratedConflictFile(storeDir, norm, deviceId, env));
      } else {
        // Append-friendly inbox or other files: prefer union merge keeping both sides without conflict markers
        const a = runGit(['show', `:2:${norm}`], { cwd: storeDir, env });
        const b = runGit(['show', `:3:${norm}`], { cwd: storeDir, env });
        const merged = [a.stdout.trimEnd(), b.stdout.trimStart()].filter(Boolean).join('\n\n') + '\n';
        fs.writeFileSync(path.join(storeDir, norm), merged, 'utf8');
        runGit(['add', norm], { cwd: storeDir, env });
      }
    }

    const cont = runGit([...GIT_AUTHOR_ARGS, 'rebase', '--continue'], {
      cwd: storeDir,
      env: { ...env, GIT_EDITOR: 'true' },
    });
    if (cont.ok) return { ok: true, forks: createdForks };
    if (/no rebase in progress/i.test(`${cont.stderr || ''}\n${cont.stdout || ''}`)) {
      return { ok: false, forks: createdForks, error: 'no rebase in progress' };
    }
  }
  runGit(['rebase', '--abort'], { cwd: storeDir, env });
  return { ok: false, forks: createdForks, error: 'rebase conflict resolution exceeded limit' };
}

function ensureLocalRepo(storeDir, remoteUrl, branch, env) {
  initMemoryStore(storeDir);
  ensureGitIgnore(storeDir);
  if (!fs.existsSync(path.join(storeDir, '.git'))) {
    const init = runGit(['init', '-b', branch], { cwd: storeDir, env });
    if (!init.ok) {
      runGit(['init'], { cwd: storeDir, env });
      runGit(['checkout', '-B', branch], { cwd: storeDir, env });
    }
  }
  if (remoteUrl) {
    const clean = stripUrlCredentials(remoteUrl);
    const hasOrigin = runGit(['remote', 'get-url', 'origin'], { cwd: storeDir, env });
    if (hasOrigin.ok) runGit(['remote', 'set-url', 'origin', clean], { cwd: storeDir, env });
    else runGit(['remote', 'add', 'origin', clean], { cwd: storeDir, env });
  }
}

export function syncPull({ storeDir = null, env = process.env, timeoutMs = 60_000, _skipAudit = false } = {}) {
  const startedAt = Date.now();
  const effTimeoutMs = resolveNetTimeoutMs(env, timeoutMs);
  const sDir = storeDir ? path.resolve(storeDir) : resolveStoreDir(null, env);
  const loaded = loadSyncConfig(env);
  const cfg = loaded.config;
  if (cfg.mode !== 'github' || !cfg.remoteUrl) {
    return { ok: true, skipped: cfg.mode || 'unconfigured', status: getSyncStatus({ storeDir: sDir, env }) };
  }
  const syncLock = acquireFileLock(path.join(sDir, SYNC_LOCK_FILE));
  if (!syncLock) return { ok: true, skipped: 'locked', status: getSyncStatus({ storeDir: sDir, env }) };

  let beforeHead = '';
  let afterHead = '';
  try {
    ensureLocalRepo(sDir, cfg.remoteUrl, cfg.branch, env);
    beforeHead = readHeadHash(sDir, 'HEAD', env);
    const token = env.SHARED_MEMORY_GIT_TOKEN || '';
    const result = withGitAskPass(token, (gitEnv) => {
      const fetch = runGitNetwork(['fetch', 'origin', cfg.branch], {
        cwd: sDir,
        env: gitEnv,
        timeoutMs: effTimeoutMs,
        remoteUrl: cfg.remoteUrl,
      });
      if (!fetch.ok) {
        // Remote branch may be empty on brand-new repo
        if (/couldn't find remote ref/i.test(fetch.stderr)) {
          return { ok: true, emptyRemote: true, forks: [] };
        }
        return { ok: false, error: formatGitError(fetch, effTimeoutMs, 'fetch failed') };
      }

      const hasHead = runGit(['rev-parse', '--verify', 'HEAD'], { cwd: sDir, env: gitEnv });
      if (!hasHead.ok) {
        let co = runGit(['checkout', '-B', cfg.branch, `origin/${cfg.branch}`], { cwd: sDir, env: gitEnv });
        if (!co.ok && /untracked working tree files would be overwritten/i.test(co.stderr)) {
          co = runGit(['checkout', '-f', '-B', cfg.branch, `origin/${cfg.branch}`], { cwd: sDir, env: gitEnv });
          if (co.ok) rebuildIndex(sDir);
        }
        return { ok: co.ok, error: co.ok ? '' : co.stderr.trim(), forks: [] };
      }

      const localHead = readHeadHash(sDir, 'HEAD', gitEnv);
      const remoteHead = readHeadHash(sDir, `origin/${cfg.branch}`, gitEnv);
      if (localHead && remoteHead && localHead === remoteHead) {
        return { ok: true, forks: [], upToDate: true };
      }

      const dirty = runGit(['status', '--porcelain'], { cwd: sDir, env: gitEnv });
      let stashed = false;
      if (dirty.stdout.trim()) {
        const st = runGit(['stash', 'push', '-u', '-m', 'orchestra-sync-autostash'], { cwd: sDir, env: gitEnv });
        if (!st.ok) {
          return { ok: false, forks: [], error: formatGitError(st, effTimeoutMs, 'stash failed') };
        }
        stashed = !/No local changes/i.test(st.stdout);
      }

      const rebase = runGit([...GIT_AUTHOR_ARGS, 'rebase', `origin/${cfg.branch}`], {
        cwd: sDir,
        env: gitEnv,
        timeoutMs,
      });
      let forks = [];
      let rebaseOk = rebase.ok;
      let errMsg = '';
      if (!rebaseOk) {
        const resolved = resolveRebaseConflicts(sDir, cfg.deviceId, gitEnv);
        rebaseOk = resolved.ok;
        forks = resolved.forks;
        errMsg = resolved.error || '';
      }

      if (stashed) {
        const pop = runGit(['stash', 'pop'], { cwd: sDir, env: gitEnv });
        if (!pop.ok && /conflict/i.test(pop.stdout + pop.stderr)) {
          const wLock = acquireFileLock(path.join(sDir, WRITE_LOCK_FILE));
          try {
            const u = runGit(['diff', '--name-only', '--diff-filter=U'], { cwd: sDir, env: gitEnv });
            for (const rel of u.stdout.split(/\r?\n/).map((x) => x.trim()).filter(Boolean)) {
              if (rel === 'MEMORY.md') {
                runGit(['checkout', '--ours', '--', 'MEMORY.md'], { cwd: sDir, env: gitEnv });
                rebuildIndex(sDir);
                runGit(['add', 'MEMORY.md'], { cwd: sDir, env: gitEnv });
              } else if (rel === PROMOTED_HASHES_FILE) {
                const a = runGit(['show', `:2:${rel}`], { cwd: sDir, env: gitEnv });
                const b = runGit(['show', `:3:${rel}`], { cwd: sDir, env: gitEnv });
                fs.writeFileSync(path.join(sDir, rel), mergeHashArrays(a.stdout, b.stdout), 'utf8');
                runGit(['add', rel], { cwd: sDir, env: gitEnv });
              } else if (/^(?:user|feedback|project|reference)\/.+\.md$/i.test(rel)) {
                forks.push(resolveCuratedConflictFile(sDir, rel, cfg.deviceId, gitEnv));
              }
            }
          } finally {
            releaseFileLock(wLock);
          }
        }
      }

      return { ok: rebaseOk, forks, error: errMsg };
    }, env);

    afterHead = readHeadHash(sDir, 'HEAD', env);
    let pulledFiles = [];
    let pulledCommits = [];
    if (result.ok) {
      if (beforeHead && afterHead && beforeHead !== afterHead) {
        const diffRes = runGit(['diff', '--name-status', `${beforeHead}..${afterHead}`], { cwd: sDir, env, timeoutMs: 8000 });
        if (diffRes.ok) pulledFiles = parseNameStatus(diffRes.stdout);
        const logRes = runGit(['log', '--oneline', '-n', '8', `${beforeHead}..${afterHead}`], { cwd: sDir, env, timeoutMs: 5000 });
        if (logRes.ok) pulledCommits = logRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      } else if (!beforeHead && afterHead) {
        pulledFiles = listTreeAsAdded(sDir, afterHead, env);
        const logRes = runGit(['log', '--oneline', '-n', '8', afterHead], { cwd: sDir, env, timeoutMs: 5000 });
        if (logRes.ok) pulledCommits = logRes.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      }
    }
    const pulled = summarizeFileChanges(pulledFiles);
    const conflicts = listConflictFiles(sDir);
    const nextStatus = !result.ok ? 'error' : conflicts.length > 0 ? 'conflict' : 'synced';
    saveSyncConfig({
      ...cfg,
      lastSyncAt: new Date().toISOString(),
      lastStatus: nextStatus,
      lastError: result.ok ? '' : String(result.error || 'pull failed').slice(0, 240),
      pendingCommits: countPendingCommits(sDir, cfg.branch, env),
    }, env);

    const out = {
      ok: result.ok,
      forks: result.forks || [],
      conflicts,
      pulled,
      pulledCommits,
      beforeHead,
      afterHead,
      durationMs: Math.max(0, Date.now() - startedAt),
      ...(result.error ? { error: result.error } : {}),
      status: getSyncStatus({ storeDir: sDir, env }),
    };
    if (!_skipAudit) {
      const { report, qc } = finalizeSyncReceipt({ action: 'pull', storeDir: sDir, env, cfg, pullRes: out, pushRes: null, startedAt });
      out.report = report;
      out.qc = qc;
      out.status = getSyncStatus({ storeDir: sDir, env });
    }
    return out;
  } finally {
    releaseFileLock(syncLock);
  }
}

export function syncPush({ storeDir = null, env = process.env, message = '', timeoutMs = 60_000, _skipAudit = false } = {}) {
  const startedAt = Date.now();
  const effTimeoutMs = resolveNetTimeoutMs(env, timeoutMs);
  const sDir = storeDir ? path.resolve(storeDir) : resolveStoreDir(null, env);
  const loaded = loadSyncConfig(env);
  const cfg = loaded.config;
  if (cfg.mode !== 'github' || !cfg.remoteUrl) {
    return { ok: true, skipped: cfg.mode || 'unconfigured', status: getSyncStatus({ storeDir: sDir, env }) };
  }
  const syncLock = acquireFileLock(path.join(sDir, SYNC_LOCK_FILE));
  if (!syncLock) return { ok: true, skipped: 'locked', status: getSyncStatus({ storeDir: sDir, env }) };

  let stagedChanges = [];
  let remoteBefore = '';
  try {
    ensureLocalRepo(sDir, cfg.remoteUrl, cfg.branch, env);
    remoteBefore = readHeadHash(sDir, `refs/remotes/origin/${cfg.branch}`, env);
    const wLock = acquireFileLock(path.join(sDir, WRITE_LOCK_FILE));
    let secretCheck = { ok: true, files: [] };
    let committed = false;
    try {
      runGit(['add', '-A'], { cwd: sDir, env });
      const staged = runGit(['diff', '--cached', '--name-only'], { cwd: sDir, env });
      const stagedFiles = staged.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (stagedFiles.length > 0) {
        const nsRes = runGit(['diff', '--cached', '--name-status'], { cwd: sDir, env, timeoutMs: 8000 });
        if (nsRes.ok) stagedChanges = parseNameStatus(nsRes.stdout);
        secretCheck = scanStoreForSecrets(sDir, stagedFiles);
        if (!secretCheck.ok) {
          runGit(['reset'], { cwd: sDir, env });
        } else {
          const msg = message || `sync(${cfg.deviceId || 'device'}): ${stagedFiles.length} file(s)`;
          const c = runGit([...GIT_AUTHOR_ARGS, 'commit', '-m', msg], { cwd: sDir, env });
          committed = c.ok;
        }
      }
    } finally {
      releaseFileLock(wLock);
    }

    if (!secretCheck.ok) {
      saveSyncConfig({
        ...cfg,
        lastSyncAt: new Date().toISOString(),
        lastStatus: 'blocked-secret',
        lastError: `Secret pattern detected in: ${secretCheck.files.join(', ')}`,
        pendingCommits: countPendingCommits(sDir, cfg.branch, env),
      }, env);
      const out = {
        ok: false,
        blocked: 'secret',
        files: secretCheck.files,
        error: `Secret pattern detected in: ${secretCheck.files.join(', ')}`,
        pushed: summarizeFileChanges([]),
        durationMs: Math.max(0, Date.now() - startedAt),
        status: getSyncStatus({ storeDir: sDir, env }),
      };
      if (!_skipAudit) {
        const { report, qc } = finalizeSyncReceipt({ action: 'push', storeDir: sDir, env, cfg, pullRes: null, pushRes: out, startedAt });
        out.report = report;
        out.qc = qc;
        out.status = getSyncStatus({ storeDir: sDir, env });
      }
      return out;
    }

    const token = env.SHARED_MEMORY_GIT_TOKEN || '';
    const hasHead = runGit(['rev-parse', '--verify', 'HEAD'], { cwd: sDir, env });
    if (!hasHead.ok) {
      return {
        ok: true,
        committed: false,
        pushed: summarizeFileChanges([]),
        upToDate: true,
        durationMs: Math.max(0, Date.now() - startedAt),
        status: getSyncStatus({ storeDir: sDir, env }),
      };
    }

    const hasRemoteRef = Boolean(remoteBefore);
    const pendingBeforePush = countPendingCommits(sDir, cfg.branch, env);
    if (hasRemoteRef && pendingBeforePush === 0 && !committed) {
      const conflicts = listConflictFiles(sDir);
      saveSyncConfig({
        ...cfg,
        lastSyncAt: new Date().toISOString(),
        lastStatus: conflicts.length > 0 ? 'conflict' : 'synced',
        lastError: '',
        pendingCommits: 0,
      }, env);
      const out = {
        ok: true,
        committed: false,
        pushed: false,
        pushedSummary: summarizeFileChanges([]),
        upToDate: true,
        commitHash: readHeadHash(sDir, 'HEAD', env).slice(0, 7),
        durationMs: Math.max(0, Date.now() - startedAt),
        status: getSyncStatus({ storeDir: sDir, env }),
      };
      if (!_skipAudit) {
        const { report, qc } = finalizeSyncReceipt({
          action: 'push',
          storeDir: sDir,
          env,
          cfg,
          pullRes: null,
          pushRes: { ...out, pushed: out.pushedSummary },
          startedAt,
        });
        out.report = report;
        out.qc = qc;
        out.status = getSyncStatus({ storeDir: sDir, env });
      }
      return out;
    }

    let pushRes = withGitAskPass(token, (gitEnv) => runGitNetwork(['push', '-u', 'origin', cfg.branch], {
      cwd: sDir,
      env: gitEnv,
      timeoutMs: effTimeoutMs,
      remoteUrl: cfg.remoteUrl,
    }), env);

    // Retry once with pull --rebase on non-fast-forward rejection
    if (!pushRes.ok && /non-fast-forward|fetch first|rejected/i.test(pushRes.stderr)) {
      releaseFileLock(syncLock);
      const pulled = syncPull({ storeDir: sDir, env, timeoutMs: effTimeoutMs });
      if (!pulled.ok) return { ok: false, committed, pushed: false, error: pulled.error, status: pulled.status };
      const relock = acquireFileLock(path.join(sDir, SYNC_LOCK_FILE));
      try {
        pushRes = withGitAskPass(token, (gitEnv) => runGitNetwork(['push', '-u', 'origin', cfg.branch], {
          cwd: sDir,
          env: gitEnv,
          timeoutMs: effTimeoutMs,
          remoteUrl: cfg.remoteUrl,
        }), env);
      } finally {
        releaseFileLock(relock);
      }
      const conflicts = listConflictFiles(sDir);
      const errText = pushRes.ok ? '' : formatGitError(pushRes, effTimeoutMs, 'push failed');
      saveSyncConfig({
        ...cfg,
        lastSyncAt: new Date().toISOString(),
        lastStatus: !pushRes.ok ? 'error' : conflicts.length > 0 ? 'conflict' : 'synced',
        lastError: errText.slice(0, 240),
        pendingCommits: countPendingCommits(sDir, cfg.branch, env),
      }, env);
      return {
        ok: pushRes.ok,
        committed,
        pushed: pushRes.ok,
        ...(pushRes.ok ? {} : { error: errText }),
        status: getSyncStatus({ storeDir: sDir, env }),
      };
    }

    const buildPushedSummary = (pushedOk) => {
      if (!pushedOk) return summarizeFileChanges([]);
      const headAfter = readHeadHash(sDir, 'HEAD', env);
      let files = [];
      if (remoteBefore && headAfter && remoteBefore !== headAfter) {
        const diffRes = runGit(['diff', '--name-status', `${remoteBefore}..${headAfter}`], { cwd: sDir, env, timeoutMs: 8000 });
        if (diffRes.ok) files = parseNameStatus(diffRes.stdout);
      } else if (stagedChanges.length > 0) {
        files = stagedChanges;
      } else if (headAfter) {
        files = listTreeAsAdded(sDir, headAfter, env);
      }
      return summarizeFileChanges(files);
    };

    const conflicts = listConflictFiles(sDir);
    const errText = pushRes.ok ? '' : formatGitError(pushRes, effTimeoutMs, 'push failed');
    const pushedSummary = buildPushedSummary(pushRes.ok);
    saveSyncConfig({
      ...cfg,
      lastSyncAt: new Date().toISOString(),
      lastStatus: !pushRes.ok ? 'error' : conflicts.length > 0 ? 'conflict' : 'synced',
      lastError: errText.slice(0, 240),
      pendingCommits: countPendingCommits(sDir, cfg.branch, env),
    }, env);
    const out = {
      ok: pushRes.ok,
      committed,
      pushed: pushRes.ok,
      pushedSummary,
      commitHash: readHeadHash(sDir, 'HEAD', env).slice(0, 7),
      durationMs: Math.max(0, Date.now() - startedAt),
      ...(pushRes.ok ? {} : { error: errText }),
      status: getSyncStatus({ storeDir: sDir, env }),
    };
    if (!_skipAudit) {
      const { report, qc } = finalizeSyncReceipt({
        action: 'push',
        storeDir: sDir,
        env,
        cfg,
        pullRes: null,
        pushRes: { ...out, pushed: out.pushedSummary },
        startedAt,
      });
      out.report = report;
      out.qc = qc;
      out.status = getSyncStatus({ storeDir: sDir, env });
    }
    return out;
  } finally {
    releaseFileLock(syncLock);
  }
}

export function syncNow({ storeDir = null, env = process.env, timeoutMs = 90_000 } = {}) {
  const startedAt = Date.now();
  const sDir = storeDir ? path.resolve(storeDir) : resolveStoreDir(null, env);
  const cfg = loadSyncConfig(env).config;
  const effTimeoutMs = resolveNetTimeoutMs(env, timeoutMs);
  const pullRes = syncPull({ storeDir: sDir, env, timeoutMs: Math.min(effTimeoutMs, 60_000), _skipAudit: true });
  if (!pullRes.ok && pullRes.skipped !== 'locked') {
    const { report, qc } = finalizeSyncReceipt({
      action: 'sync',
      storeDir: sDir,
      env,
      cfg,
      pullRes,
      pushRes: null,
      startedAt,
    });
    return {
      ...pullRes,
      report,
      qc,
      status: getSyncStatus({ storeDir: sDir, env }),
    };
  }
  const pushRes = syncPush({ storeDir: sDir, env, timeoutMs: effTimeoutMs, _skipAudit: true });
  if (pushRes.skipped && (!pullRes || pullRes.skipped)) {
    return {
      ok: true,
      skipped: pushRes.skipped,
      pull: pullRes,
      push: pushRes,
      forks: [],
      status: pushRes.status || getSyncStatus({ storeDir: sDir, env }),
    };
  }
  const pushForAudit = {
    ...pushRes,
    pushed: pushRes.pushedSummary || (typeof pushRes.pushed === 'object' ? pushRes.pushed : summarizeFileChanges([])),
  };
  const { report, qc } = finalizeSyncReceipt({
    action: 'sync',
    storeDir: sDir,
    env,
    cfg,
    pullRes,
    pushRes: pushForAudit,
    startedAt,
  });
  return {
    ok: qc.verdict !== 'FAIL',
    ...(qc.verdict === 'FAIL' ? {
      error: report.error || qc.summary || 'sync QC failed',
      ...(pushRes.blocked ? { blocked: pushRes.blocked } : {}),
    } : {}),
    pull: pullRes,
    push: pushRes,
    forks: pullRes.forks || [],
    report,
    qc,
    status: getSyncStatus({ storeDir: sDir, env }),
  };
}

export function setupSync({
  storeDir = null,
  env = process.env,
  remoteUrl = '',
  repoName = DEFAULT_SYNC_REPO,
  createPrivate = false,
  localOnly = false,
  syncRole = 'primary',
  branch = 'main',
  allowPublic = false,
  allowLocalRemote = true,
  verification = null,
  privacyChecker = null,
  ghCheck = null,
} = {}) {
  const sDir = storeDir ? path.resolve(storeDir) : resolveStoreDir(null, env);
  const existing = loadSyncConfig(env).config;
  const deviceId = existing.deviceId || generateDeviceId(env);
  const safeRole = syncRole === 'replica' ? 'replica' : 'primary';

  if (localOnly) {
    saveSyncConfig({
      ...existing,
      mode: 'local-only',
      repoName: repoName || DEFAULT_SYNC_REPO,
      remoteUrl: '',
      branch: branch || 'main',
      deviceId,
      syncRole: safeRole,
      lastStatus: 'local-only',
      lastError: '',
      pendingCommits: 0,
      verifiedLogin: '',
      verifiedOwner: '',
      verifiedRepoId: null,
      verifiedSlug: '',
      verifiedAt: null,
      authMethod: '',
    }, env);
    return { ok: true, mode: 'local-only', status: getSyncStatus({ storeDir: sDir, env }) };
  }

  let resolvedRemote = String(remoteUrl || '').trim();
  const ghBin = resolveBinary('gh', env);
  if (!resolvedRemote && createPrivate) {
    const repoCheck = validateGitHubSyncTarget({ createPrivate: true, repoName: repoName || DEFAULT_SYNC_REPO });
    if (!repoCheck.ok) {
      return {
        ok: false,
        mode: existing.mode || 'local-only',
        reason: repoCheck.reason,
        error: repoCheck.error,
        status: getSyncStatus({ storeDir: sDir, env }),
      };
    }
    const isGhReady = typeof ghCheck === 'function' ? Boolean(ghCheck(env)) : checkGhAvailable(env);
    if (!isGhReady) {
      return {
        ok: false,
        mode: existing.mode || 'local-only',
        reason: 'gh-unavailable',
        error: 'gh CLI unavailable or not authenticated — paste a private repo URL directly or run gh auth login',
        status: getSyncStatus({ storeDir: sDir, env }),
      };
    }
    const createRes = spawnSync(ghBin, ['repo', 'create', repoCheck.repoName, '--private'], {
      env: nonInteractiveEnv(env),
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    if (createRes.status !== 0 && !/already exists/i.test(createRes.stderr)) {
      return {
        ok: false,
        mode: existing.mode || 'local-only',
        error: (createRes.stderr || 'failed to create private repo').trim(),
        status: getSyncStatus({ storeDir: sDir, env }),
      };
    }
    const viewRes = spawnSync(ghBin, ['repo', 'view', repoCheck.repoName, '--json', 'url,isPrivate'], {
      env: nonInteractiveEnv(env),
      encoding: 'utf8',
      timeout: 25_000,
      windowsHide: true,
    });
    if (viewRes.status === 0) {
      try {
        const info = JSON.parse(String(viewRes.stdout || '{}'));
        if (info.isPrivate === false && !allowPublic) {
          return {
            ok: false,
            mode: existing.mode || 'local-only',
            error: 'refusing to bind public repository',
            reason: 'public-repo-rejected',
            status: getSyncStatus({ storeDir: sDir, env }),
          };
        }
        if (info.url) resolvedRemote = normalizeRemoteUrl(`${info.url.replace(/\/+$/, '')}.git`);
      } catch {
        // fall through
      }
    }
  }

  if (!resolvedRemote) {
    return {
      ok: false,
      mode: existing.mode || 'local-only',
      error: 'remoteUrl is required (or pass createPrivate / localOnly)',
      status: getSyncStatus({ storeDir: sDir, env }),
    };
  }

  let verifiedMeta = {
    verifiedLogin: '',
    verifiedOwner: '',
    verifiedRepoId: null,
    verifiedSlug: '',
    verifiedAt: null,
    authMethod: '',
  };
  if (verification && typeof verification === 'object') {
    const vRemote = normalizeRemoteUrl(verification.remoteUrl || '');
    if (vRemote !== resolvedRemote || verification.isPrivate !== true) {
      return {
        ok: false,
        mode: existing.mode || 'local-only',
        reason: 'verification-mismatch',
        error: 'GitHub authorization verification does not match the requested private repository.',
        status: getSyncStatus({ storeDir: sDir, env }),
      };
    }
    verifiedMeta = {
      verifiedLogin: String(verification.authedLogin || ''),
      verifiedOwner: String(verification.owner || ''),
      verifiedRepoId: verification.repoId != null && Number.isFinite(Number(verification.repoId)) ? Number(verification.repoId) : null,
      verifiedSlug: String(verification.slug || parseGitHubRepoSlug(resolvedRemote) || ''),
      verifiedAt: String(verification.verifiedAt || new Date().toISOString()),
      authMethod: String(verification.authMethod || 'github-device-flow'),
    };
  } else {
    const privacy = verifyPrivateRemote(resolvedRemote, {
      env,
      allowPublic,
      allowLocalRemote,
      checkRunner: privacyChecker,
    });
    if (!privacy.ok) {
      return {
        ok: false,
        mode: existing.mode || 'local-only',
        error: privacy.error || `remote rejected: ${privacy.reason}`,
        reason: privacy.reason,
        status: getSyncStatus({ storeDir: sDir, env }),
      };
    }
    resolvedRemote = privacy.remoteUrl || normalizeRemoteUrl(resolvedRemote);
  }

  const urlSlug = parseGitHubRepoSlug(resolvedRemote);
  const resolvedRepoName = urlSlug
    ? urlSlug.split('/')[1]
    : (repoName || path.basename(resolvedRemote, '.git') || DEFAULT_SYNC_REPO);

  ensureLocalRepo(sDir, resolvedRemote, branch || 'main', env);
  saveSyncConfig({
    ...existing,
    mode: 'github',
    repoName: resolvedRepoName,
    remoteUrl: resolvedRemote,
    branch: branch || 'main',
    deviceId,
    syncRole: safeRole,
    lastStatus: 'idle',
    lastError: '',
    ...verifiedMeta,
  }, env);

  return { ok: true, mode: 'github', status: getSyncStatus({ storeDir: sDir, env }) };
}

export function bootstrapCloudMemory({
  storeDir = null,
  env = process.env,
  remoteUrl = env.SHARED_MEMORY_REMOTE || '',
  token = env.SHARED_MEMORY_GIT_TOKEN || '',
  branch = 'main',
  syncRole = 'replica',
  allowPublic = false,
  privacyChecker = null,
  ghCheck = null,
} = {}) {
  const sDir = storeDir ? path.resolve(storeDir) : resolveStoreDir(null, env);
  const rawRemote = String(remoteUrl || '').trim();
  if (!rawRemote) {
    return { ok: false, error: 'SHARED_MEMORY_REMOTE (or --remote) is required' };
  }
  const privacy = verifyPrivateRemote(rawRemote, { env, allowPublic, allowLocalRemote: true, checkRunner: privacyChecker });
  if (!privacy.ok) {
    return { ok: false, error: privacy.error || `refusing to bootstrap: ${privacy.reason}`, reason: privacy.reason };
  }
  const cleanRemote = privacy.remoteUrl || normalizeRemoteUrl(rawRemote);

  const existingCfg = loadSyncConfig(env).config;
  const keepVerified = existingCfg.remoteUrl === cleanRemote ? {
    verifiedLogin: existingCfg.verifiedLogin || '',
    verifiedOwner: existingCfg.verifiedOwner || '',
    verifiedRepoId: existingCfg.verifiedRepoId ?? null,
    verifiedSlug: existingCfg.verifiedSlug || '',
    verifiedAt: existingCfg.verifiedAt || null,
    authMethod: existingCfg.authMethod || '',
  } : {};
  const deviceId = existingCfg.deviceId || generateDeviceId(env);
  if (fs.existsSync(path.join(sDir, '.git'))) {
    saveSyncConfig({
      mode: 'github',
      repoName: path.basename(cleanRemote, '.git') || DEFAULT_SYNC_REPO,
      remoteUrl: cleanRemote,
      branch,
      deviceId,
      syncRole: syncRole === 'primary' ? 'primary' : 'replica',
      lastStatus: 'idle',
      lastError: '',
      ...keepVerified,
    }, env);
    return syncPull({ storeDir: sDir, env });
  }

  const hasExistingFiles = fs.existsSync(sDir) && fs.readdirSync(sDir).some((n) => n !== '.git');
  if (hasExistingFiles) {
    ensureLocalRepo(sDir, cleanRemote, branch, env);
    saveSyncConfig({
      mode: 'github',
      repoName: path.basename(cleanRemote, '.git') || DEFAULT_SYNC_REPO,
      remoteUrl: cleanRemote,
      branch,
      deviceId,
      syncRole: syncRole === 'primary' ? 'primary' : 'replica',
      lastStatus: 'idle',
      lastError: '',
      ...keepVerified,
    }, env);
    const pulled = syncPull({ storeDir: sDir, env });
    return {
      ...pulled,
      mode: 'github',
      adoptedExisting: true,
      status: pulled.status || getSyncStatus({ storeDir: sDir, env }),
    };
  }

  fs.mkdirSync(path.dirname(sDir), { recursive: true });
  const gitBin = resolveBinary('git', env);
  const cloneRes = withGitAskPass(token, (gitEnv) => spawnSync(
    gitBin,
    ['clone', '--depth', '50', '--branch', branch, cleanRemote, sDir],
    { env: gitEnv, encoding: 'utf8', timeout: 30_000, windowsHide: true },
  ), env);

  if (cloneRes.status !== 0) {
    const errText = (cloneRes.stderr || 'git clone failed').trim();
    if (/remote branch .* not found|empty repository|couldn't find remote ref|does not appear to be a git repository/i.test(errText) && /not found|empty|couldn't find/i.test(errText)) {
      ensureLocalRepo(sDir, cleanRemote, branch, env);
      saveSyncConfig({
        mode: 'github',
        repoName: path.basename(cleanRemote, '.git') || DEFAULT_SYNC_REPO,
        remoteUrl: cleanRemote,
        branch,
        deviceId,
        syncRole: syncRole === 'primary' ? 'primary' : 'replica',
        lastSyncAt: new Date().toISOString(),
        lastStatus: 'idle',
        lastError: '',
        pendingCommits: 0,
        ...keepVerified,
      }, env);
      return { ok: true, mode: 'github', emptyRemote: true, status: getSyncStatus({ storeDir: sDir, env }) };
    }
    return { ok: false, error: errText };
  }
  initMemoryStore(sDir);
  ensureGitIgnore(sDir);
  saveSyncConfig({
    mode: 'github',
    repoName: path.basename(cleanRemote, '.git') || DEFAULT_SYNC_REPO,
    remoteUrl: cleanRemote,
    branch,
    deviceId,
    syncRole: syncRole === 'primary' ? 'primary' : 'replica',
    lastSyncAt: new Date().toISOString(),
    lastStatus: 'synced',
    lastError: '',
    pendingCommits: 0,
    ...keepVerified,
  }, env);
  return { ok: true, mode: 'github', cloned: true, status: getSyncStatus({ storeDir: sDir, env }) };
}

export function triggerBackgroundSync(action = 'sync', { env = process.env, debounceSec = 0 } = {}) {
  if (env.ORCHESTRA_KIT_NO_MEMORY_SYNC === '1' || env.CI === 'true') return false;
  const { config } = loadSyncConfig(env);
  if (config.mode !== 'github' || !config.remoteUrl) return false;
  const safeAction = ['pull', 'push', 'sync'].includes(action) ? action : 'sync';
  if (safeAction === 'push' && debounceSec > 0) {
    const marker = path.join(resolveStateDir(env), 'telemetry', DEBOUNCE_MARKER_FILE);
    try {
      const st = fs.statSync(marker);
      if (Date.now() - st.mtimeMs < debounceSec * 1000) return false;
    } catch {
      // no recent push marker
    }
    try {
      fs.mkdirSync(path.dirname(marker), { recursive: true });
      fs.writeFileSync(marker, String(Date.now()), 'utf8');
    } catch {
      // ignore marker write failure
    }
  }
  try {
    const selfFile = fileURLToPath(import.meta.url);
    const child = spawn(process.execPath, [selfFile, safeAction], {
      env,
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.unref?.();
    return true;
  } catch {
    return false;
  }
}

export function parseSyncArgs(argv) {
  const [cmd = 'status', ...rest] = argv;
  const opts = {
    cmd,
    dir: null,
    remote: '',
    repo: DEFAULT_SYNC_REPO,
    createPrivate: false,
    localOnly: false,
    role: 'primary',
    branch: 'main',
    allowPublic: false,
    json: false,
  };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (a === '--dir') opts.dir = rest[++i] ?? null;
    else if (a === '--remote') opts.remote = rest[++i] ?? '';
    else if (a === '--repo') opts.repo = rest[++i] ?? DEFAULT_SYNC_REPO;
    else if (a === '--create-private') opts.createPrivate = true;
    else if (a === '--local-only') opts.localOnly = true;
    else if (a === '--role') opts.role = rest[++i] ?? 'primary';
    else if (a === '--branch') opts.branch = rest[++i] ?? 'main';
    else if (a === '--allow-public') opts.allowPublic = true;
    else if (a === '--json') opts.json = true;
  }
  return opts;
}

export function runSyncCli(argv = process.argv.slice(2), env = process.env) {
  const opts = parseSyncArgs(argv);
  let res;
  switch (opts.cmd) {
    case 'status':
      res = { ok: true, ...getSyncStatus({ storeDir: opts.dir, env }) };
      break;
    case 'setup':
      res = setupSync({
        storeDir: opts.dir,
        env,
        remoteUrl: opts.remote,
        repoName: opts.repo,
        createPrivate: opts.createPrivate,
        localOnly: opts.localOnly,
        syncRole: opts.role,
        branch: opts.branch,
        allowPublic: opts.allowPublic,
      });
      break;
    case 'bootstrap':
      res = bootstrapCloudMemory({
        storeDir: opts.dir,
        env,
        remoteUrl: opts.remote || env.SHARED_MEMORY_REMOTE || '',
        token: env.SHARED_MEMORY_GIT_TOKEN || '',
        branch: opts.branch,
        syncRole: opts.role || 'replica',
        allowPublic: opts.allowPublic,
      });
      break;
    case 'pull':
      res = syncPull({ storeDir: opts.dir, env });
      break;
    case 'push':
      res = syncPush({ storeDir: opts.dir, env });
      break;
    case 'sync':
      res = syncNow({ storeDir: opts.dir, env });
      break;
    default:
      res = { ok: false, error: `unknown sync command: ${opts.cmd}` };
  }
  if (opts.json || process.argv.includes('--json')) {
    process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  } else {
    process.stdout.write(`${JSON.stringify(res)}\n`);
  }
  return res.ok ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = runSyncCli(process.argv.slice(2), process.env);
}
