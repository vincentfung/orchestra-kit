// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Loopback HTTP server for the dispatch panel: HTML, JSON snapshots, SSE
// stream, and an authenticated endpoint for other agents to push events.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitEvent } from './store.mjs';
import { normalizeEvent, sanitizeId } from './schema.mjs';
import { createHub } from './hub.mjs';
import { ICON_RULES, renderSpriteSvg } from './icons.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 64 * 1024;
const MAX_EVENTS = 50;
const MAX_STREAMS = 20;
const SUB_LOCALHOST = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.localhost$/;

export function isLoopbackHost(rawHost) {
  if (typeof rawHost !== 'string') return false;
  const h = rawHost.trim();
  if (!h || /[\s@/?#\\]/.test(h)) return false;

  if (h.startsWith('[')) {
    const close = h.indexOf(']');
    if (close <= 1) return false;
    const rest = h.slice(close + 1);
    if (rest) {
      if (!/^:\d+$/.test(rest)) return false;
      const portNum = Number(rest.slice(1));
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
    }
  } else {
    const firstColon = h.indexOf(':');
    if (firstColon !== -1) {
      if (h.indexOf(':', firstColon + 1) !== -1) return false;
      const portStr = h.slice(firstColon + 1);
      if (!/^\d+$/.test(portStr)) return false;
      const portNum = Number(portStr);
      if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return false;
    }
  }

  let u;
  try {
    u = new URL(`http://${h}`);
  } catch {
    return false;
  }
  if (u.username || u.password || u.pathname !== '/' || u.search || u.hash) return false;

  const host = u.hostname.toLowerCase();
  return host === '127.0.0.1'
    || host === 'localhost'
    || SUB_LOCALHOST.test(host)
    || host === '[::1]'
    || host === '[::ffff:7f00:1]'
    || host === '[::ffff:127.0.0.1]';
}

export function injectPanelTemplate(template, {
  version = '2.6.2',
  sprite = renderSpriteSvg(),
  rules = ICON_RULES,
} = {}) {
  const safeRules = JSON.stringify(rules).replace(/</g, '\\u003c');
  return String(template)
    .replaceAll('__VERSION__', () => String(version))
    .replace('<!--__ICON_SPRITE__-->', () => String(sprite))
    .replace('__ICON_RULES__', () => safeRules);
}

export function findPreload(env = process.env) {
  const candidates = [
    env.ANTIGRAVITY_APP_DATA_DIR && path.join(env.ANTIGRAVITY_APP_DATA_DIR, 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
    path.join(os.homedir(), '.gemini', 'antigravity', 'lib', 'node_modules', 'sidecar_sdk', 'preload.js'),
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      return fs.readFileSync(p, 'utf8');
    } catch {
      // try next candidate
    }
  }
  return '';
}

function tokenOk(expected, provided) {
  const exp = String(expected || '');
  const prov = String(provided || '');
  if (!exp || !prov) return false;
  const a = createHash('sha256').update(prov, 'utf8').digest();
  const b = createHash('sha256').update(exp, 'utf8').digest();
  return timingSafeEqual(a, b);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(Object.assign(new Error('body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

export async function startServer({
  port = 0,
  token = '',
  version = '2.6.2',
  hostScope = '',
  hub = null,
  env = process.env,
  panelFile = path.join(HERE, 'panel.html'),
  pollMs = 500,
} = {}) {
  const scope = sanitizeId(String(hostScope || env.ORCHESTRA_KIT_HOST_SCOPE || '').toLowerCase(), '');
  const activeHub = hub || createHub({ env, hostScope: scope });
  const authToken = token || randomBytes(18).toString('base64url');
  let panelMtimeMs = 0;
  let panelHtml = '';
  const loadPanelHtml = () => {
    try {
      const st = fs.statSync(panelFile);
      if (!panelHtml || st.mtimeMs !== panelMtimeMs) {
        panelHtml = injectPanelTemplate(fs.readFileSync(panelFile, 'utf8'), { version });
        panelMtimeMs = st.mtimeMs;
      }
    } catch {
      if (!panelHtml) panelHtml = injectPanelTemplate(fs.readFileSync(panelFile, 'utf8'), { version });
    }
    return panelHtml;
  };
  loadPanelHtml();
  const preload = findPreload(env);
  const streams = new Set();
  let lastClientAt = 0;
  let boundPort = port;

  const hostOk = (req, provided) => {
    const h = String(req.headers.host || '').trim();
    if (!h) return false;
    return isLoopbackHost(h) || tokenOk(authToken, provided);
  };

  const send = (res, status, type, body, extra = {}) => {
    res.writeHead(status, {
      'Content-Type': type,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...extra,
    });
    res.end(body);
  };
  const json = (res, status, obj) => send(res, status, 'application/json; charset=utf-8', JSON.stringify(obj));

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://127.0.0.1:${boundPort}`);
      const route = url.pathname;
      const rawProvided = req.headers['x-sidecar-token'] || url.searchParams.get('token');
      const provided = Array.isArray(rawProvided) ? rawProvided[0] : rawProvided;

      if (req.method === 'GET' && route === '/preload.js') {
        return send(res, 200, 'application/javascript; charset=utf-8', preload);
      }
      if (!hostOk(req, provided)) return send(res, 403, 'text/plain; charset=utf-8', 'forbidden host');

      if (req.method === 'GET' && route === '/healthz') {
        return json(res, 200, {
          ok: true,
          version,
          ...(scope ? { hostScope: scope } : {}),
          activeClients: streams.size,
          lastClientAt,
        });
      }
      if (req.method === 'GET' && route === '/') {
        return send(res, 200, 'text/html; charset=utf-8', loadPanelHtml(), {
          'Content-Security-Policy':
            "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'",
        });
      }

      if (!route.startsWith('/api/')) return send(res, 404, 'text/plain; charset=utf-8', 'not found');
      if (!tokenOk(authToken, provided)) {
        return json(res, 401, { error: 'unauthorized' });
      }

      const sessionId = sanitizeId(url.searchParams.get('session') || '', '');

      if (req.method === 'GET' && route === '/api/sessions') return json(res, 200, { sessions: activeHub.list(), focusedSessionId: activeHub.getFocusedSessionId?.() || '' });
      if (req.method === 'GET' && route === '/api/snapshot') return json(res, 200, activeHub.snapshot(sessionId));

      if (req.method === 'GET' && route === '/api/appearance') {
        if (typeof activeHub.getAppearance !== 'function') return json(res, 501, { error: 'appearance unavailable' });
        return json(res, 200, activeHub.getAppearance());
      }

      if (req.method === 'POST' && route === '/api/appearance') {
        if (typeof activeHub.setAppearance !== 'function') return json(res, 501, { error: 'appearance unavailable' });
        let body = {};
        try {
          const raw = await readBody(req);
          if (raw.trim()) body = JSON.parse(raw);
        } catch (err) {
          return json(res, err.status || 400, { error: err.status === 413 ? 'body too large' : 'invalid json' });
        }
        return json(res, 200, activeHub.setAppearance(body));
      }

      if (req.method === 'GET' && route === '/api/memory/overview') {
        const q = url.searchParams.get('q') || '';
        const type = url.searchParams.get('type') || 'all';
        const inboxScope = url.searchParams.get('inboxScope') || 'all';
        const domain = url.searchParams.get('domain') || '';
        const workspace = url.searchParams.get('workspace') || '';
        return json(res, 200, activeHub.memoryOverview(sessionId, { q, type, inboxScope, domain, workspace }));
      }

      if (req.method === 'GET' && route === '/api/memory/rsi') {
        const out = typeof activeHub.getMemoryRsi === 'function'
          ? activeHub.getMemoryRsi()
          : { ok: true, mode: 'zero-config', counts: { total: 0, constitutionalLocked: 0, candidate: 0, shadow: 0, active: 0, deprecated: 0, superseded: 0 }, rules: [], transitions: [], proposals: [], standardRefDrift: { checked: 0, driftCount: 0, remoteUnverifiedCount: 0, items: [] } };
        return json(res, 200, out);
      }

      if (req.method === 'GET' && route === '/api/memory/episodes') {
        const lim = Number(url.searchParams.get('limit')) || 60;
        const list = typeof activeHub.listEpisodeItems === 'function'
          ? activeHub.listEpisodeItems({ sessionId, limit: Math.min(Math.max(lim, 1), 200) })
          : { files: 0, total: 0, items: [] };
        return json(res, 200, { ok: true, ...list });
      }

      if (req.method === 'GET' && route === '/api/memory/search') {
        const q = url.searchParams.get('q') || '';
        const type = url.searchParams.get('type') || 'all';
        const domain = url.searchParams.get('domain') || '';
        const workspace = url.searchParams.get('workspace') || '';
        const includeSuperseded = url.searchParams.get('includeSuperseded') === '1' || url.searchParams.get('includeSuperseded') === 'true';
        const lim = Number(url.searchParams.get('limit')) || 20;
        const resSearch = typeof activeHub.searchMemoryItems === 'function'
          ? activeHub.searchMemoryItems({ q, type, domain, workspace, includeSuperseded, limit: Math.min(Math.max(lim, 1), 50) })
          : { items: [], metrics: { fallback: true } };
        return json(res, 200, { ok: true, ...resSearch });
      }

      if (req.method === 'GET' && route === '/api/memory/thoughts') {
        const resTh = typeof activeHub.getSessionThoughts === 'function'
          ? activeHub.getSessionThoughts(sessionId)
          : { ok: true, window: null, thoughts: [] };
        return json(res, 200, resTh);
      }

      if (req.method === 'POST' && route === '/api/memory/thought-feedback') {
        let body = {};
        try {
          const raw = await readBody(req);
          if (raw.trim()) body = JSON.parse(raw);
        } catch (err) {
          return json(res, err.status || 400, { error: err.status === 413 ? 'body too large' : 'invalid json' });
        }
        const out = typeof activeHub.recordThoughtVerdict === 'function'
          ? activeHub.recordThoughtVerdict({
              memoryId: typeof body?.memoryId === 'string' ? body.memoryId : '',
              verdict: typeof body?.verdict === 'string' ? body.verdict : '',
              sessionId: sanitizeId(body?.session || sessionId, sessionId),
            })
          : { ok: false };
        return json(res, out.ok ? 200 : 400, out);
      }

      if (req.method === 'GET' && route === '/api/memory/item') {
        const itemId = url.searchParams.get('id') || '';
        if (!itemId) return json(res, 400, { error: 'missing id' });
        try {
          const item = activeHub.memoryItem(itemId);
          if (!item) return json(res, 404, { error: 'not found' });
          return json(res, 200, item);
        } catch (e) {
          if (e?.code === 'INVALID_ID') return json(res, 400, { error: e.message });
          throw e;
        }
      }

      if (req.method === 'POST' && route === '/api/memory/summarize') {
        let body = {};
        try {
          const raw = await readBody(req);
          if (raw.trim()) body = JSON.parse(raw);
        } catch (err) {
          return json(res, err.status || 400, { error: err.status === 413 ? 'body too large' : 'invalid json' });
        }
        const targetSid = sanitizeId(body?.session || sessionId, sessionId);
        const force = Boolean(body?.force === true || url.searchParams.get('force') === '1');
        const lang = String(body?.lang || url.searchParams.get('lang') || 'zh');
        const result = await activeHub.summarizeMemory(targetSid, { force, lang });
        return json(res, 200, result);
      }

      if (req.method === 'POST' && route === '/api/memory/sync') {
        const originHdr = String(req.headers.origin || '').trim();
        if (originHdr) {
          let originOk = false;
          try {
            const ou = new URL(originHdr);
            originOk = ou.protocol === 'http:' && isLoopbackHost(ou.hostname);
          } catch {
            originOk = false;
          }
          if (!originOk) return json(res, 403, { ok: false, error: 'cross-origin request rejected' });
        }
        let body = {};
        try {
          const raw = await readBody(req);
          if (raw.trim()) body = JSON.parse(raw);
        } catch (err) {
          return json(res, err.status || 400, { error: err.status === 413 ? 'body too large' : 'invalid json' });
        }
        const allowedActions = ['sync', 'pull', 'push', 'setup', 'auth_start', 'auth_poll', 'auth_confirm', 'auth_cancel'];
        const rawAction = body?.action === undefined ? 'sync' : String(body.action);
        if (!allowedActions.includes(rawAction)) {
          return json(res, 400, { ok: false, error: `unknown sync action: ${rawAction}` });
        }
        const action = rawAction;
        const result = typeof activeHub.syncMemory === 'function'
          ? await activeHub.syncMemory({
              action,
              remoteUrl: typeof body?.remoteUrl === 'string' ? body.remoteUrl : '',
              repoName: typeof body?.repoName === 'string' ? body.repoName : '',
              createPrivate: body?.createPrivate === true,
              localOnly: body?.localOnly === true,
              syncRole: body?.syncRole === 'replica' ? 'replica' : 'primary',
              branch: typeof body?.branch === 'string' ? body.branch : 'main',
              allowOrg: body?.allowOrg === true,
              challengeId: typeof body?.challengeId === 'string' ? body.challengeId : '',
              confirmCode: typeof body?.confirmCode === 'string' ? body.confirmCode : '',
            })
          : { ok: false, error: 'sync unavailable' };
        const status = result?.blocked === 'secret'
          ? 409
          : (['setup', 'auth_start', 'auth_confirm', 'auth_poll'].includes(action) && result?.ok === false && result?.status !== 'pending')
            ? 400
            : 200;
        return json(res, status, result);
      }

      if (req.method === 'GET' && route === '/api/stream') {
        if (streams.size >= MAX_STREAMS) return json(res, 429, { error: 'too many streams' });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        let lastRev = -1;
        let lastBotRev = -1;
        let lastFp = '';
        let lastAppRev = '';
        let lastSessionId = '';
        let lastFocusedId = '';
        let ticks = 0;
        const push = () => {
          if (res.destroyed || res.writableEnded) {
            cleanup();
            return;
          }
          try {
            const snap = activeHub.snapshot(sessionId);
            const fp = snap.memory?.fingerprint || '';
            const bRev = snap.botRev || 0;
            const appRev = snap.appearanceRev || '';
            const curSid = snap.session?.id || '';
            const curFid = snap.focusedSessionId || '';
            ticks += 1;
            if (curSid !== lastSessionId || curFid !== lastFocusedId || snap.rev !== lastRev || bRev !== lastBotRev || fp !== lastFp || appRev !== lastAppRev || ticks >= 6) {
              lastSessionId = curSid;
              lastFocusedId = curFid;
              lastRev = snap.rev;
              lastBotRev = bRev;
              lastFp = fp;
              lastAppRev = appRev;
              ticks = 0;
              res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
            } else {
              res.write(': keep-alive\n\n');
            }
          } catch {
            cleanup();
          }
        };
        const timer = setInterval(push, pollMs);
        const handle = { timer, res };
        streams.add(handle);
        lastClientAt = Date.now();
        const cleanup = () => {
          clearInterval(timer);
          streams.delete(handle);
        };
        res.on('close', cleanup);
        res.on('error', cleanup);
        req.on('aborted', cleanup);
        req.on('error', cleanup);
        push();
        return undefined;
      }

      if (req.method === 'POST' && route === '/api/events') {
        let body;
        try {
          body = JSON.parse(await readBody(req));
        } catch (err) {
          return json(res, err.status || 400, { error: err.status === 413 ? 'body too large' : 'invalid json' });
        }
        const list = (Array.isArray(body) ? body : [body]).slice(0, MAX_EVENTS);
        let accepted = 0;
        for (const raw of list) {
          if (scope && raw && typeof raw === 'object' && raw.host && String(raw.host).toLowerCase() !== scope) continue;
          const stamped = scope && raw && typeof raw === 'object' ? { ...raw, host: raw.host || scope } : raw;
          if (normalizeEvent(stamped) && emitEvent(stamped, { env, hostScope: scope })) accepted += 1;
        }
        if (accepted > 0) activeHub.refresh?.({ force: true });
        return json(res, 202, { accepted, rejected: list.length - accepted });
      }

      return json(res, 404, { error: 'not found' });
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.end();
      void err;
    }
  });

  server.keepAliveTimeout = 65_000;
  server.headersTimeout = 66_000;
  server.on('clientError', (_err, socket) => {
    try {
      if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } catch {}
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  boundPort = server.address().port;
  const origin = `http://127.0.0.1:${boundPort}`;

  const close = () =>
    new Promise((resolve) => {
      for (const s of streams) {
        clearInterval(s.timer);
        s.res.end();
      }
      streams.clear();
      server.close(() => resolve());
      server.closeAllConnections?.();
    });

  return { server, origin, port: boundPort, token: authToken, url: `${origin}/?token=${encodeURIComponent(authToken)}`, close };
}
