import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHub } from '../lib/dispatch-hub/hub.mjs';
import { startServer } from '../lib/dispatch-hub/server.mjs';
import { transcriptPath } from '../lib/dispatch-hub/antigravity.mjs';
import { emitEvent } from '../lib/dispatch-hub/store.mjs';
import { sampleSteps } from './antigravity.test.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('hub-server-test-');
});

after(() => removeDir(tmp));

function rawHttpGet(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('dispatch hub multi-source aggregation', () => {
  test('discovers Antigravity transcripts, generic event streams, skill catalog, and memory counts', () => {
    const home = path.join(tmp, 'home-hub');
    const appDir = path.join(tmp, 'agy-app');
    const memDir = path.join(tmp, 'shared-mem');

    fs.mkdirSync(home, { recursive: true });
    fs.writeFileSync(path.join(home, 'skill-catalog.json'), JSON.stringify({ count: 42, skills: [] }));

    fs.mkdirSync(path.join(memDir, 'user'), { recursive: true });
    fs.mkdirSync(path.join(memDir, 'inbox', '2026-12-16'), { recursive: true });
    fs.writeFileSync(path.join(memDir, 'user', 'pref.md'), '# Pref\n');
    fs.writeFileSync(path.join(memDir, 'inbox', '2026-12-16', 'note.md'), '# Note\n');

    const tFile = transcriptPath(appDir, 'conv-agy-1');
    fs.mkdirSync(path.dirname(tFile), { recursive: true });
    fs.writeFileSync(tFile, sampleSteps().map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const env = { ORCHESTRA_KIT_HOME: home };
    emitEvent({ session: 'conv-ext-1', host: 'codex', kind: 'session.start', title: 'External Codex Run' }, { env });
    emitEvent({ session: 'conv-ext-1', host: 'codex', kind: 'bot.start', id: 'b-ext', role: 'Codex Worker', external: true }, { env });

    const hub = createHub({ env, home, appDir, memoryDir: memDir });
    const list = hub.list();
    assert.equal(list.length, 2);

    const agySnap = hub.snapshot('conv-agy-1');
    assert.equal(agySnap.session.title, 'Build the thing');
    assert.equal(agySnap.skills.catalogCount, 42);
    assert.deepEqual(agySnap.memory, { curated: 1, inbox: 1 });

    const extSnap = hub.snapshot('conv-ext-1');
    assert.equal(extSnap.session.host, 'codex');
    assert.equal(extSnap.bots[0].role, 'Codex Worker');
    assert.equal(extSnap.bots[0].external, true);
  });
});

describe('dispatch hub HTTP and SSE server', () => {
  test('serves panel HTML, enforces Host and token auth, ingests events, and streams SSE snapshots', async () => {
    const home = path.join(tmp, 'home-srv');
    const appDir = path.join(tmp, 'agy-srv');
    const memDir = path.join(tmp, 'mem-srv');
    const env = { ORCHESTRA_KIT_HOME: home };
    const hub = createHub({ env, home, appDir, memoryDir: memDir });

    const panel = await startServer({ port: 0, token: 'test-secret-token', version: '1.0.0', hub, env, pollMs: 100 });
    try {
      // /healthz is open on loopback
      const hz = await fetch(`${panel.origin}/healthz`);
      assert.equal(hz.status, 200);
      assert.deepEqual(await hz.json(), { ok: true, version: '1.0.0' });

      // / serves CSP-protected panel HTML
      const htmlRes = await fetch(`${panel.origin}/`);
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.headers.get('content-security-policy')?.includes("default-src 'none'"));
      const html = await htmlRes.text();
      assert.ok(html.includes('data-st-dispatch-root="panel"'));

      // /preload.js responds 200
      const preloadRes = await fetch(`${panel.origin}/preload.js`);
      assert.equal(preloadRes.status, 200);

      // Host header guard allows proxied loopback hosts and tokenized requests, rejects external Host
      for (const h of ['127.0.0.1:5387', 'localhost:9999', 'dispatch.localhost:443']) {
        const okProxy = await rawHttpGet(panel.port, '/', { Host: h });
        assert.equal(okProxy.status, 200, `expected 200 for Host ${h}`);
      }
      const okTokenHost = await rawHttpGet(panel.port, `/?token=${encodeURIComponent(panel.token)}`, { Host: 'sidecar.internal' });
      assert.equal(okTokenHost.status, 200);

      const badHostHealth = await rawHttpGet(panel.port, '/healthz', { Host: 'evil.example:8080' });
      assert.equal(badHostHealth.status, 403);
      const badHostRoot = await rawHttpGet(panel.port, '/', { Host: 'evil.example:8080' });
      assert.equal(badHostRoot.status, 403);

      // /api/* requires token
      const unauth = await fetch(`${panel.origin}/api/snapshot`);
      assert.equal(unauth.status, 401);

      // Initial empty snapshot via header auth
      const emptyRes = await fetch(`${panel.origin}/api/snapshot`, { headers: { 'x-sidecar-token': panel.token } });
      assert.equal(emptyRes.status, 200);
      const emptySnap = await emptyRes.json();
      assert.equal(emptySnap.session.phase, 'empty');

      // POST /api/events ingests valid events and rejects bad ones, redacting secrets
      const secretVal = 'sk-' + 'b'.repeat(24);
      const postRes = await fetch(`${panel.origin}/api/events?token=${encodeURIComponent(panel.token)}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { session: 'live-1', host: 'claude', kind: 'session.start', title: 'Live Task' },
          { session: 'live-1', host: 'claude', kind: 'tool.start', id: 'call-1', name: 'run_command', summary: `curl ${secretVal}` },
          { kind: 'invalid.kind' },
        ]),
      });
      assert.equal(postRes.status, 202);
      assert.deepEqual(await postRes.json(), { accepted: 2, rejected: 1 });

      // Force hub discovery interval refresh by reading /api/sessions
      const sessRes = await fetch(`${panel.origin}/api/sessions`, { headers: { 'x-sidecar-token': panel.token } });
      const sessJson = await sessRes.json();
      assert.ok(sessJson.sessions.some((s) => s.id === 'live-1'));

      const liveRes = await fetch(`${panel.origin}/api/snapshot?session=live-1`, { headers: { 'x-sidecar-token': panel.token } });
      const liveSnap = await liveRes.json();
      assert.equal(liveSnap.session.title, 'Live Task');
      assert.equal(liveSnap.tools.running[0].name, 'run_command');
      assert.equal(liveSnap.tools.running[0].summary.includes('bbbb'), false);

      // SSE /api/stream emits an initial snapshot event frame
      const sseRes = await fetch(`${panel.origin}/api/stream?session=live-1&token=${encodeURIComponent(panel.token)}`);
      assert.equal(sseRes.status, 200);
      assert.ok(sseRes.headers.get('content-type')?.includes('text/event-stream'));
      const reader = sseRes.body.getReader();
      let received = '';
      while (!received.includes('event: snapshot')) {
        const { value, done } = await reader.read();
        if (done) break;
        received += new TextDecoder().decode(value);
      }
      await reader.cancel();
      assert.ok(received.includes('event: snapshot'));
      assert.ok(received.includes('Live Task'));
    } finally {
      await panel.close();
    }
  });
});
