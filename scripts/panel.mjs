#!/usr/bin/env node
// Host-scoped standalone Orchestra Dispatch panel launcher.
// Enforces strict host isolation via hub-<host>.lock so each host views only its own sessions.
//
//   node scripts/panel.mjs --host <antigravity|codex|zcode|dsh> [--port 0] [--reuse] [--json]

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHub } from '../lib/dispatch-hub/hub.mjs';
import { sanitizeId } from '../lib/dispatch-hub/schema.mjs';
import { startServer } from '../lib/dispatch-hub/server.mjs';
import { clearHubLock, readHubLock, writeHubLock } from '../lib/dispatch-hub/store.mjs';
import { runAutoPromote } from '../skills/team-memory/scripts/auto-promote.mjs';

const HERE_FILE = fileURLToPath(import.meta.url);

export function parseArgs(argv) {
  const o = { host: '', port: 0, reuse: true, json: false, daemon: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--host') o.host = argv[++i] ?? '';
    else if (a === '--port') o.port = Number(argv[++i] ?? 0);
    else if (a === '--no-reuse') o.reuse = false;
    else if (a === '--reuse') o.reuse = true;
    else if (a === '--json') o.json = true;
    else if (a === '--daemon') o.daemon = true;
    else if (a === '--help' || a === '-h') {
      console.log('Usage: panel.mjs --host <antigravity|codex|zcode|dsh> [--port 0] [--no-reuse] [--json]');
      process.exit(0);
    } else throw new Error(`unknown argument: ${a}`);
  }
  return o;
}

export function probeHealth(port, timeoutMs = 800) {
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

export async function ensureHostPanel({
  hostScope = 'agent',
  port = 0,
  token = '',
  env = process.env,
  reuse = true,
  spawnDetached = false,
  version = env.ORCHESTRA_KIT_PANEL_VERSION || '2.0.0-alpha.1',
} = {}) {
  const scope = sanitizeId(String(hostScope || env.ORCHESTRA_KIT_HOST_SCOPE || 'agent').toLowerCase(), 'agent');

  if (reuse) {
    const lock = readHubLock(env, scope);
    if (lock?.port && lock?.url) {
      const health = await probeHealth(Number(lock.port));
      const scopeOk = !scope || scope === 'agent' ? !health?.hostScope || health.hostScope === scope : health?.hostScope === scope;
      if (health?.ok && scopeOk) {
        return {
          reused: true,
          host: scope,
          port: Number(lock.port),
          origin: lock.origin || `http://127.0.0.1:${lock.port}`,
          url: lock.url,
          token: lock.token || '',
          close: async () => {},
        };
      }
    }
  }

  if (spawnDetached) {
    const child = spawn(
      process.execPath,
      [HERE_FILE, '--host', scope, '--port', String(port || 0), '--json'],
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
      }, 6000);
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
    child.unref?.();
    return { ...info, close: async () => {} };
  }

  const hub = createHub({ env, hostScope: scope });
  const srv = await startServer({
    port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
    token: token || (env.ORCHESTRA_KIT_PANEL_TOKEN || '').trim(),
    version,
    hostScope: scope,
    hub,
    env,
  });

  writeHubLock(env, scope, {
    port: srv.port,
    origin: srv.origin,
    url: srv.url,
    token: srv.token,
    version,
  });

  return {
    reused: false,
    host: scope,
    port: srv.port,
    origin: srv.origin,
    url: srv.url,
    token: srv.token,
    close: async () => {
      clearHubLock(env, scope);
      await srv.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const args = parseArgs(process.argv.slice(2));
  const scope = sanitizeId(String(args.host || process.env.ORCHESTRA_KIT_HOST_SCOPE || 'agent').toLowerCase(), 'agent');
  const panel = await ensureHostPanel({
    hostScope: scope,
    port: args.port,
    reuse: args.reuse,
    env: process.env,
  });

  if (args.json) {
    console.log(JSON.stringify({ reused: panel.reused, host: panel.host, port: panel.port, origin: panel.origin, url: panel.url }));
  } else {
    console.log(`[orchestra-dispatch:${panel.host}] ${panel.reused ? 'reused' : 'listening'} ${panel.origin}`);
    console.log(`[orchestra-dispatch:${panel.host}] open ${panel.url}`);
  }

  if (panel.reused) process.exit(0);

  let initTimer = null;
  let schedTimer = null;
  if (process.env.ORCHESTRA_KIT_NO_SCHEDULER !== '1') {
    const tick = async () => {
      try { await runAutoPromote({ trigger: 'schedule', env: process.env }); } catch {}
    };
    initTimer = setTimeout(tick, 60_000);
    initTimer.unref?.();
    schedTimer = setInterval(tick, 30 * 60 * 1000);
    schedTimer.unref?.();
  }

  let closing = false;
  const shutdown = async () => {
    if (closing) return;
    closing = true;
    if (initTimer) clearTimeout(initTimer);
    if (schedTimer) clearInterval(schedTimer);
    await panel.close();
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
