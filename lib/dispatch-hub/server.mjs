// Loopback HTTP server for the dispatch panel: HTML, JSON snapshots, SSE
// stream, and an authenticated endpoint for other agents to push events.

import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { emitEvent } from './store.mjs';
import { normalizeEvent, sanitizeId } from './schema.mjs';
import { createHub } from './hub.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MAX_BODY = 64 * 1024;
const MAX_EVENTS = 50;
const MAX_STREAMS = 20;
const LOOPBACK_HOST = /^(?:127\.0\.0\.1|localhost|\[::1\]|[a-z0-9-]+(?:\.[a-z0-9-]+)*\.localhost)(?::\d+)?$/i;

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
  const a = Buffer.from(String(provided || ''), 'utf8');
  const b = Buffer.from(String(expected || ''), 'utf8');
  return b.length > 0 && a.length === b.length && timingSafeEqual(a, b);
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
  version = '1.0.1',
  hub = createHub(),
  env = process.env,
  panelFile = path.join(HERE, 'panel.html'),
  pollMs = 1000,
} = {}) {
  const authToken = token || randomBytes(18).toString('base64url');
  const panelHtml = fs.readFileSync(panelFile, 'utf8').replaceAll('__VERSION__', version);
  const preload = findPreload(env);
  const streams = new Set();
  let boundPort = port;

  const hostOk = (req, provided) => {
    const h = String(req.headers.host || '').trim().toLowerCase();
    return !h || LOOPBACK_HOST.test(h) || tokenOk(authToken, provided);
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

      if (req.method === 'GET' && route === '/healthz') return json(res, 200, { ok: true, version });
      if (req.method === 'GET' && route === '/') {
        return send(res, 200, 'text/html; charset=utf-8', panelHtml, {
          'Content-Security-Policy':
            "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'",
        });
      }

      if (!route.startsWith('/api/')) return send(res, 404, 'text/plain; charset=utf-8', 'not found');
      if (!tokenOk(authToken, provided)) {
        return json(res, 401, { error: 'unauthorized' });
      }

      const sessionId = sanitizeId(url.searchParams.get('session') || '', '');

      if (req.method === 'GET' && route === '/api/sessions') return json(res, 200, { sessions: hub.list() });
      if (req.method === 'GET' && route === '/api/snapshot') return json(res, 200, hub.snapshot(sessionId));

      if (req.method === 'GET' && route === '/api/stream') {
        if (streams.size >= MAX_STREAMS) return json(res, 429, { error: 'too many streams' });
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-store',
          Connection: 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        let lastRev = -1;
        let ticks = 0;
        const push = () => {
          const snap = hub.snapshot(sessionId);
          ticks += 1;
          if (snap.rev !== lastRev || ticks >= 3) {
            lastRev = snap.rev;
            ticks = 0;
            res.write(`event: snapshot\ndata: ${JSON.stringify(snap)}\n\n`);
          } else {
            res.write(': keep-alive\n\n');
          }
        };
        push();
        const timer = setInterval(push, pollMs);
        const handle = { timer, res };
        streams.add(handle);
        req.on('close', () => {
          clearInterval(timer);
          streams.delete(handle);
        });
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
          if (normalizeEvent(raw) && emitEvent(raw, { env })) accepted += 1;
        }
        if (accepted > 0) hub.refresh?.({ force: true });
        return json(res, 202, { accepted, rejected: list.length - accepted });
      }

      return json(res, 404, { error: 'not found' });
    } catch (err) {
      if (!res.headersSent) json(res, 500, { error: 'internal error' });
      else res.end();
      void err;
    }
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
