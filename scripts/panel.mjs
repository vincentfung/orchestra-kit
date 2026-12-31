#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Host-scoped standalone Orchestra Dispatch panel launcher.
// Enforces strict host isolation via hub-<host>.lock so each host views only its own sessions.
//
//   node scripts/panel.mjs --host <antigravity|codex|zcode|dsh> [--port 0] [--reuse] [--json]

import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHub } from '../lib/dispatch-hub/hub.mjs';
import { sanitizeId } from '../lib/dispatch-hub/schema.mjs';
import { startServer } from '../lib/dispatch-hub/server.mjs';
import { clearHubLock, hubLockPath, readHubLock, writeHubLock } from '../lib/dispatch-hub/store.mjs';
import { runAutoPromote } from '../skills/team-memory/scripts/auto-promote.mjs';
import { triggerBackgroundSync } from '../skills/team-memory/scripts/memory-sync.mjs';

const HERE_FILE = fileURLToPath(import.meta.url);

export const HOST_PREFERRED_PORTS = Object.freeze({
  antigravity: 46310,
  codex: 46311,
  zcode: 46312,
  dsh: 46313,
});

export function preferredHostPort(scope) {
  const key = String(scope || '').toLowerCase();
  if (HOST_PREFERRED_PORTS[key]) return HOST_PREFERRED_PORTS[key];
  let hash = 0;
  for (let i = 0; i < key.length; i += 1) {
    hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
  }
  return 46320 + (Math.abs(hash) % 80);
}

function hostTokenPath(env, scope) {
  return hubLockPath(env, scope).replace(/\.lock$/i, '.token');
}

function resolveHostToken(env, scope, explicitToken = '', persist = false) {
  const direct = String(explicitToken || env.ORCHESTRA_KIT_PANEL_TOKEN || '').trim();
  if (direct) return direct;
  const fromLock = String(readHubLock(env, scope)?.token || '').trim();
  const tokFile = hostTokenPath(env, scope);
  let fromFile = '';
  try {
    fromFile = fs.readFileSync(tokFile, 'utf8').trim();
  } catch {
    // ignore missing token file
  }
  const token = fromFile || fromLock || (persist ? crypto.randomBytes(18).toString('base64url') : '');
  if (persist && token && token !== fromFile) {
    try {
      fs.mkdirSync(path.dirname(tokFile), { recursive: true });
      fs.writeFileSync(tokFile, `${token}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // ignore token persistence failure
    }
  }
  return token;
}

function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

const LOOPBACK_URL_RE = /^http:\/\/127\.0\.0\.1:\d{1,5}\/(?:\?token=[A-Za-z0-9_-]+)?$/;

export function openBrowserUrl(url, { env = process.env, opener = null } = {}) {
  const safeUrl = String(url || '').trim();
  if (!LOOPBACK_URL_RE.test(safeUrl)) return { opened: false, reason: 'invalid-url' };
  if (env.ORCHESTRA_KIT_NO_AUTO_OPEN === '1' || env.CI === 'true') {
    return { opened: false, reason: 'disabled' };
  }
  if (typeof opener === 'function') {
    try {
      opener(safeUrl);
      return { opened: true, reason: 'custom' };
    } catch {
      return { opened: false, reason: 'error' };
    }
  }
  try {
    let child;
    if (process.platform === 'win32') {
      child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
      });
    } else if (process.platform === 'darwin') {
      child = spawn('open', [safeUrl], { detached: true, stdio: 'ignore', windowsHide: true });
    } else {
      child = spawn('xdg-open', [safeUrl], { detached: true, stdio: 'ignore', windowsHide: true });
    }
    child.on?.('error', () => {});
    child.unref?.();
    return { opened: true, reason: 'spawned' };
  } catch {
    return { opened: false, reason: 'error' };
  }
}

export function parseArgs(argv) {
  const o = { host: '', port: 0, reuse: true, json: false, daemon: false, open: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--host') o.host = argv[++i] ?? '';
    else if (a === '--port') o.port = Number(argv[++i] ?? 0);
    else if (a === '--no-reuse') o.reuse = false;
    else if (a === '--reuse') o.reuse = true;
    else if (a === '--json') o.json = true;
    else if (a === '--daemon') o.daemon = true;
    else if (a === '--open') o.open = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: panel.mjs --host <antigravity|codex|zcode|dsh> [--port 0] [--no-reuse] [--open] [--json]');
      process.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

export function probeHealth(port, timeoutMs = 2000) {
  return new Promise((resolve) => {
    if (!Number.isInteger(port) || port <= 0 || port >= 65536) return resolve(null);
    const req = http.request({ host: '127.0.0.1', port, path: '/healthz', method: 'GET', timeout: timeoutMs }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => {
        if (res.statusCode !== 200) return resolve(null);
        try {
          resolve(JSON.parse(body));
        } catch {
          resolve(null);
        }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
    req.end();
  });
}

async function probeHealthWithRetry(port, { pid = 0, timeoutMs = 2000 } = {}) {
  const first = await probeHealth(port, timeoutMs);
  if (first) return first;
  if (pid && isPidAlive(pid)) {
    await new Promise((r) => setTimeout(r, 250));
    return probeHealth(port, timeoutMs);
  }
  return null;
}

function startingLockPath(env, scope) {
  return `${hubLockPath(env, scope)}.starting`;
}

function tryAcquireStartingLock(env, scope, staleMs = 8000) {
  const file = startingLockPath(env, scope);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(file, 'wx');
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`, 'utf8');
      fs.closeSync(fd);
      return file;
    } catch (err) {
      if (err?.code !== 'EEXIST') return null;
      try {
        const st = fs.statSync(file);
        if (Date.now() - st.mtimeMs > staleMs) {
          fs.rmSync(file, { force: true });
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

async function waitForActiveClient(port, timeoutMs = 0) {
  const safePort = Number(port);
  let latest = await probeHealth(safePort);
  if (!timeoutMs || timeoutMs <= 0 || Number(latest?.activeClients || 0) > 0) {
    return latest;
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 100));
    latest = await probeHealth(safePort);
    if (Number(latest?.activeClients || 0) > 0) return latest;
  }
  return latest;
}

function formatPanelResult({
  reused,
  host,
  port,
  origin,
  url,
  token = '',
  activeClients = 0,
  launchAttempted = false,
  opened = false,
  close = async () => {},
}) {
  const clients = Number(activeClients || 0);
  const displayVerified = clients > 0;
  return {
    reused: Boolean(reused),
    opened: Boolean(opened),
    launchAttempted: Boolean(launchAttempted),
    activeClients: clients,
    displayVerified,
    needsHostOpen: !displayVerified,
    host,
    port: Number(port),
    origin: origin || `http://127.0.0.1:${port}`,
    url,
    token,
    close,
  };
}

async function waitForRunningPanel(env, scope, expectedVersion = '', timeoutMs = 3500) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const lock = readHubLock(env, scope);
    if (lock?.port && lock?.url) {
      const health = await probeHealth(Number(lock.port));
      const scopeOk = !scope || scope === 'agent' ? !health?.hostScope || health.hostScope === scope : health?.hostScope === scope;
      const versionOk = !expectedVersion || !health?.version || health.version === expectedVersion;
      if (health?.ok && scopeOk && versionOk) {
        return formatPanelResult({
          reused: true,
          opened: false,
          launchAttempted: false,
          activeClients: Number(health?.activeClients || 0),
          host: scope,
          port: Number(lock.port),
          origin: lock.origin || `http://127.0.0.1:${lock.port}`,
          url: lock.url,
          token: lock.token || '',
        });
      }
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  return null;
}

export async function ensureHostPanel({
  hostScope = 'agent',
  port = 0,
  token = '',
  env = process.env,
  reuse = true,
  spawnDetached = false,
  autoOpen = false,
  verifyWaitMs = 0,
  opener = null,
  version = env.ORCHESTRA_KIT_PANEL_VERSION || '2.6.1',
} = {}) {
  const scope = sanitizeId(String(hostScope || env.ORCHESTRA_KIT_HOST_SCOPE || 'agent').toLowerCase(), 'agent');
  const waitMs = Number.isFinite(Number(verifyWaitMs)) ? Math.max(0, Math.trunc(Number(verifyWaitMs))) : 0;

  const tryReuseExisting = async () => {
    const lock = readHubLock(env, scope);
    if (lock?.port && lock?.url) {
      const lockPort = Number(lock.port);
      let health = await probeHealthWithRetry(lockPort, { pid: Number(lock.pid || 0) });
      const scopeOk = !scope || scope === 'agent' ? !health?.hostScope || health.hostScope === scope : health?.hostScope === scope;
      const versionOk = !version || !health?.version || health.version === version;
      if (health?.ok && scopeOk && !versionOk) {
        if (Number.isInteger(lock.pid) && lock.pid !== process.pid) {
          try { process.kill(lock.pid, 'SIGTERM'); } catch {}
          await new Promise((r) => setTimeout(r, 150));
        }
        return null;
      }
      if (health?.ok && scopeOk && versionOk) {
        let activeClients = Number(health?.activeClients || 0);
        if (activeClients > 0) {
          return formatPanelResult({
            reused: true,
            opened: false,
            launchAttempted: false,
            activeClients,
            host: scope,
            port: lockPort,
            origin: lock.origin || `http://127.0.0.1:${lockPort}`,
            url: lock.url,
            token: lock.token || '',
          });
        }
        let launchAttempted = false;
        let opened = false;
        if (autoOpen) {
          const openRes = openBrowserUrl(lock.url, { env, opener });
          launchAttempted = openRes.opened;
          if (waitMs > 0) {
            health = await waitForActiveClient(lockPort, waitMs);
            activeClients = Number(health?.activeClients || 0);
          }
          opened = activeClients > 0;
        }
        return formatPanelResult({
          reused: true,
          opened,
          launchAttempted,
          activeClients,
          host: scope,
          port: lockPort,
          origin: lock.origin || `http://127.0.0.1:${lockPort}`,
          url: lock.url,
          token: lock.token || '',
        });
      }
    }
    return null;
  };

  if (reuse) {
    const existing = await tryReuseExisting();
    if (existing) return existing;
  }

  let startLock = null;
  if (reuse) {
    startLock = tryAcquireStartingLock(env, scope);
    if (!startLock) {
      const waited = await waitForRunningPanel(env, scope, version);
      if (waited) return waited;
      // Retry acquiring stale lock once before falling through
      startLock = tryAcquireStartingLock(env, scope, 0);
    }
  }

  try {
    if (reuse) {
      const existingAfterLock = await tryReuseExisting();
      if (existingAfterLock) return existingAfterLock;
    }

    if (spawnDetached) {
      const childArgs = [HERE_FILE, '--host', scope, '--port', String(port || 0), '--json'];
      if (autoOpen && !opener) childArgs.push('--open');
      const child = spawn(
        process.execPath,
        childArgs,
        {
          env: { ...env, ORCHESTRA_KIT_HOST_SCOPE: scope, ...(token ? { ORCHESTRA_KIT_PANEL_TOKEN: token } : {}) },
          detached: true,
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        },
      );
      const info = await new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          try { child.kill(); } catch {}
          reject(new Error(`timed out launching panel for ${scope}`));
        }, 10_000);
        let buf = '';
        child.stdout.setEncoding('utf8');
        child.stdout.on('data', (d) => {
          buf += d;
          const idx = buf.indexOf('\n');
          if (idx !== -1) {
            clearTimeout(timer);
            try {
              resolve(JSON.parse(buf.slice(0, idx)));
            } catch (e) {
              reject(e);
            }
          }
        });
        child.on('error', (e) => { clearTimeout(timer); reject(e); });
        child.on('exit', (code) => {
          clearTimeout(timer);
          reject(new Error(`panel process exited (${code}) before ready`));
        });
      });
      child.stdout?.removeAllListeners();
      child.stdout?.destroy();
      child.unref?.();
      let launchAttempted = Boolean(info?.launchAttempted);
      let activeClients = Number(info?.activeClients || 0);
      if (autoOpen && opener && info?.url && activeClients === 0 && !launchAttempted) {
        const openRes = openBrowserUrl(info.url, { env, opener });
        launchAttempted = openRes.opened;
      }
      if (activeClients === 0 && waitMs > 0 && Number(info?.port) > 0) {
        const health = await waitForActiveClient(Number(info.port), waitMs);
        activeClients = Number(health?.activeClients || 0);
      }
      return formatPanelResult({
        reused: Boolean(info?.reused),
        opened: activeClients > 0 && launchAttempted,
        launchAttempted,
        activeClients,
        host: info?.host || scope,
        port: Number(info?.port || 0),
        origin: info?.origin || (info?.port ? `http://127.0.0.1:${info.port}` : ''),
        url: info?.url || '',
        token: info?.token || '',
      });
    }

    const hub = createHub({ env, hostScope: scope });
    const reqPort = Number.isInteger(port) && port > 0 && port < 65536 ? port : 0;
    const stableToken = resolveHostToken(env, scope, token, reuse);
    let srv;
    if (reqPort === 0 && reuse && env.ORCHESTRA_KIT_EPHEMERAL_PORT !== '1') {
      try {
        srv = await startServer({
          port: preferredHostPort(scope),
          token: stableToken,
          version,
          hostScope: scope,
          hub,
          env,
        });
      } catch (err) {
        if (err?.code !== 'EADDRINUSE' && err?.code !== 'EACCES') throw err;
      }
    }
    if (!srv) {
      srv = await startServer({
        port: reqPort,
        token: stableToken,
        version,
        hostScope: scope,
        hub,
        env,
      });
    }

    const openRes = autoOpen ? openBrowserUrl(srv.url, { env, opener }) : { opened: false };
    let activeClients = 0;
    if (autoOpen && waitMs > 0) {
      const health = await waitForActiveClient(srv.port, waitMs);
      activeClients = Number(health?.activeClients || 0);
    }

    writeHubLock(env, scope, {
      port: srv.port,
      origin: srv.origin,
      url: srv.url,
      token: srv.token,
      version,
    });

    return formatPanelResult({
      reused: false,
      opened: activeClients > 0 && openRes.opened,
      launchAttempted: openRes.opened,
      activeClients,
      host: scope,
      port: srv.port,
      origin: srv.origin,
      url: srv.url,
      token: srv.token,
      close: async () => {
        if (readHubLock(env, scope)?.pid === process.pid) {
          clearHubLock(env, scope);
        }
        await srv.close();
      },
    });
  } finally {
    if (startLock) {
      try { fs.rmSync(startLock, { force: true }); } catch {}
    }
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.stdout.on('error', () => {});
  process.stderr.on('error', () => {});
  process.on('unhandledRejection', () => {});
  process.on('uncaughtException', (err) => {
    if (err?.code === 'EPIPE' || err?.code === 'ECONNRESET' || err?.code === 'ERR_STREAM_WRITE_AFTER_END') return;
    try { process.stderr.write(`[orchestra-dispatch] uncaught: ${err?.message || err}\n`); } catch {}
  });
  const args = parseArgs(process.argv.slice(2));
  const scope = sanitizeId(String(args.host || process.env.ORCHESTRA_KIT_HOST_SCOPE || 'agent').toLowerCase(), 'agent');
  const panel = await ensureHostPanel({
    hostScope: scope,
    port: args.port,
    reuse: args.reuse,
    autoOpen: args.open,
    env: process.env,
  });

  if (args.json) {
    console.log(JSON.stringify({
      reused: panel.reused,
      opened: Boolean(panel.opened),
      launchAttempted: Boolean(panel.launchAttempted),
      activeClients: Number(panel.activeClients || 0),
      displayVerified: Boolean(panel.displayVerified),
      needsHostOpen: Boolean(panel.needsHostOpen),
      host: panel.host,
      port: panel.port,
      origin: panel.origin,
      url: panel.url,
    }));
  } else {
    console.log(`[orchestra-dispatch:${panel.host}] ${panel.reused ? 'reused' : 'listening'} ${panel.origin}`);
    console.log(`[orchestra-dispatch:${panel.host}] open ${panel.url}`);
    if (!panel.displayVerified) {
      console.log(`[orchestra-dispatch:${panel.host}] activeClients=0; open or focus this URL in the host built-in browser`);
    }
  }

  if (panel.reused) process.exit(0);

  let initTimer = null;
  let schedTimer = null;
  let syncTimer = null;
  if (process.env.ORCHESTRA_KIT_NO_SCHEDULER !== '1') {
    const tick = async () => {
      try { await runAutoPromote({ trigger: 'schedule', env: process.env }); } catch {}
    };
    initTimer = setTimeout(tick, 60_000);
    initTimer.unref?.();
    schedTimer = setInterval(tick, 30 * 60 * 1000);
    schedTimer.unref?.();
    if (process.env.ORCHESTRA_KIT_NO_MEMORY_SYNC !== '1') {
      syncTimer = setInterval(() => {
        try { triggerBackgroundSync('sync', { env: process.env }); } catch {}
      }, 15 * 60 * 1000);
      syncTimer.unref?.();
    }
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    if (initTimer) clearTimeout(initTimer);
    if (schedTimer) clearInterval(schedTimer);
    if (syncTimer) clearInterval(syncTimer);
    await panel.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
