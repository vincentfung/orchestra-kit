// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { createHub } from '../lib/dispatch-hub/hub.mjs';
import { isLoopbackHost, startServer } from '../lib/dispatch-hub/server.mjs';
import { transcriptPath } from '../lib/dispatch-hub/antigravity.mjs';
import { emitEvent } from '../lib/dispatch-hub/store.mjs';
import { setupSync } from '../skills/team-memory/scripts/memory-sync.mjs';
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
    assert.equal(agySnap.memory.curated, 1);
    assert.equal(agySnap.memory.inbox, 1);
    assert.ok(agySnap.memory.fingerprint);
    assert.equal(agySnap.memory.sessionInjected, false);
    assert.equal(agySnap.memory.sessionReferenced, 0);
    assert.equal(agySnap.memory.sessionCaptured, 0);

    const extSnap = hub.snapshot('conv-ext-1');
    assert.equal(extSnap.session.host, 'codex');
    assert.equal(extSnap.bots[0].role, 'Codex Worker');
    assert.equal(extSnap.bots[0].external, true);
  });

  test('tails linked child subagent transcripts into parent bot telemetry and hides child from top-level session list', () => {
    const home = path.join(tmp, 'home-child');
    const appDir = path.join(tmp, 'agy-child');
    const memDir = path.join(tmp, 'mem-child');
    fs.mkdirSync(home, { recursive: true });
    fs.mkdirSync(memDir, { recursive: true });

    const parentFile = transcriptPath(appDir, 'parent-conv-1');
    fs.mkdirSync(path.dirname(parentFile), { recursive: true });
    fs.writeFileSync(parentFile, sampleSteps().map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const subId = '11111111-2222-3333-4444-555555555555';
    const childFile = transcriptPath(appDir, subId);
    fs.mkdirSync(path.dirname(childFile), { recursive: true });
    const childSteps = [
      { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:04Z', content: 'Audit server' },
      {
        step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:05Z',
        model: 'gemini-4-hydrogen', input_tokens: 4000, cache_read_tokens: 29000, output_tokens: 1000,
        tool_calls: [
          { name: 'update_focus', args: { focus: JSON.stringify('Auditing panel server') } },
          { name: 'read_file', args: { Path: JSON.stringify('/home/user/repo/server.mjs') } },
        ],
      },
      { step_index: 2, type: 'GENERIC', created_at: '2026-01-01T00:00:06Z', content: 'ok' },
      { step_index: 3, type: 'GENERIC', created_at: '2026-01-01T00:00:07Z', content: 'file body' },
    ];
    fs.writeFileSync(childFile, childSteps.map((s) => JSON.stringify(s)).join('\n') + '\n', 'utf8');

    const hub = createHub({ env: { ORCHESTRA_KIT_HOME: home }, home, appDir, memoryDir: memDir });
    const list = hub.list();
    assert.deepEqual(list.map((x) => x.id), ['parent-conv-1']);

    const snap = hub.snapshot('parent-conv-1');
    assert.equal(snap.bots.length, 1);
    const bot = snap.bots[0];
    assert.equal(bot.shortModel, 'Hydrogen');
    assert.equal(bot.contextPercent, 3.4);
    assert.equal(bot.toolCount, 2);
    assert.equal(bot.focus, 'Auditing panel server');
    assert.equal(bot.recentTools[0].name, 'read_file');
    assert.equal(snap.botSummary.total, 1);
    assert.equal(snap.botSummary.done, 1);
    assert.equal(snap.botSummary.toolCount, 2);
    assert.equal(snap.botSummary.totalTokens, 34000);
  });
});

describe('dispatch hub HTTP and SSE server', () => {
  test('isLoopbackHost validates loopback hostnames, IPv6 forms, and port bounds', () => {
    for (const h of [
      '127.0.0.1:5387',
      'localhost',
      'dispatch.localhost:443',
      '[::1]:8080',
      '[0:0:0:0:0:0:0:1]:8080',
      '[::ffff:127.0.0.1]:8080',
    ]) {
      assert.equal(isLoopbackHost(h), true, `expected isLoopbackHost(${JSON.stringify(h)}) to be true`);
    }

    for (const h of [
      '',
      '   ',
      'evil.example:8080',
      '127.0.0.1:0',
      '127.0.0.1:65536',
      '127.0.0.1:99999',
      '127.0.0.1:abc',
      '127.0.0.1@evil.example',
    ]) {
      assert.equal(isLoopbackHost(h), false, `expected isLoopbackHost(${JSON.stringify(h)}) to be false`);
    }
  });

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
      assert.deepEqual(await hz.json(), { ok: true, version: '1.0.0', activeClients: 0, lastClientAt: 0 });

      // / serves CSP-protected dual-theme panel HTML
      const htmlRes = await fetch(`${panel.origin}/`);
      assert.equal(htmlRes.status, 200);
      assert.ok(htmlRes.headers.get('content-security-policy')?.includes("default-src 'none'"));
      const html = await htmlRes.text();
      assert.ok(html.includes('data-st-dispatch-root="panel"'));
      assert.ok(html.includes('data-theme="dark"'));
      assert.ok(html.includes('data-theme="light"'));
      assert.ok(html.includes('prefers-color-scheme'));
      assert.ok(html.includes('/api/memory/sync'));
      assert.ok(html.includes('syncBindBtn'));
      assert.ok(html.includes('syncCreateBtn'));
      assert.ok(html.includes('syncUrlPlaceholder'));
      assert.ok(html.includes('st-sync-report'));
      assert.ok(html.includes('syncQcPass'));
      assert.ok(html.includes('syncBugViewBtn'));
      assert.ok(html.includes('st-bot-canvas-wrap'));
      assert.ok(html.includes('container-type: inline-size'));
      assert.ok(html.includes('st-bot-edges'));
      assert.ok(html.includes('st-bot-node-tags'));
      assert.ok(html.includes('st-bot-node-meta'));
      assert.ok(html.includes('st-bot-dur'));
      assert.ok(html.includes('data-edge-mode'));
      assert.ok(html.includes('data-fold-layer'));
      assert.ok(html.includes('botSearchEl'));
      assert.ok(!html.includes("'data-bot-layout': 1"));
      assert.match(html, /@media \(prefers-reduced-motion: reduce\)[^{]*\{[^}]*\.st-edge-flow/);
      assert.ok(html.includes('botGraphView'));
      assert.ok(html.includes('botStandby'));
      assert.ok(html.includes('data-capped'));
      assert.ok(!/<form\b/i.test(html));

      // /preload.js responds 200
      const preloadRes = await fetch(`${panel.origin}/preload.js`);
      assert.equal(preloadRes.status, 200);

      // Host header guard allows proxied loopback hosts and tokenized requests, rejects external/malformed Host
      for (const h of [
        '127.0.0.1:5387',
        'localhost:9999',
        'dispatch.localhost:443',
        '[0:0:0:0:0:0:0:1]:8080',
        '[::ffff:127.0.0.1]:8080',
      ]) {
        const okProxy = await rawHttpGet(panel.port, '/', { Host: h });
        assert.equal(okProxy.status, 200, `expected 200 for Host ${h}`);
      }
      const okTokenHost = await rawHttpGet(panel.port, `/?token=${encodeURIComponent(panel.token)}`, { Host: 'sidecar.internal' });
      assert.equal(okTokenHost.status, 200);
      const okPreloadProxy = await rawHttpGet(panel.port, '/preload.js', { Host: 'sidecar.internal' });
      assert.equal(okPreloadProxy.status, 200);

      const badHostHealth = await rawHttpGet(panel.port, '/healthz', { Host: 'evil.example:8080' });
      assert.equal(badHostHealth.status, 403);
      for (const badHost of ['evil.example:8080', '   ', '127.0.0.1:70000']) {
        const badHostRoot = await rawHttpGet(panel.port, '/', { Host: badHost });
        assert.equal(badHostRoot.status, 403, `expected 403 for Host ${JSON.stringify(badHost)}`);
      }

      // Missing and empty Host headers over raw TCP -> 403 (Node http.request auto-fills Host: '' with 127.0.0.1:port)
      const rawTcpGet = (rawReq) => new Promise((resolve, reject) => {
        const socket = net.connect({ host: '127.0.0.1', port: panel.port }, () => {
          socket.write(rawReq);
        });
        let raw = '';
        socket.setEncoding('utf8');
        socket.on('data', (chunk) => { raw += chunk; });
        socket.on('end', () => resolve(raw));
        socket.on('error', reject);
      });
      assert.match(await rawTcpGet('GET / HTTP/1.0\r\nConnection: close\r\n\r\n'), /^HTTP\/1\.[01] 403\b/);
      assert.match(await rawTcpGet('GET / HTTP/1.1\r\nHost: \r\nConnection: close\r\n\r\n'), /^HTTP\/1\.[01] 403\b/);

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

      // SSE /api/stream emits an initial snapshot event frame and updates /healthz activeClients 0 -> 1 -> 0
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
      const hzActive = await (await fetch(`${panel.origin}/healthz`)).json();
      assert.equal(hzActive.activeClients, 1);
      assert.ok(hzActive.lastClientAt > 0);
      await reader.cancel();
      let hzAfter = hzActive;
      for (let i = 0; i < 20; i += 1) {
        hzAfter = await (await fetch(`${panel.origin}/healthz`)).json();
        if (hzAfter.activeClients === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }
      assert.equal(hzAfter.activeClients, 0);
      assert.ok(received.includes('event: snapshot'));
      assert.ok(received.includes('Live Task'));
    } finally {
      await panel.close();
    }
  });

  test('exposes read-only /api/memory/overview and /api/memory/item with auth, filtering, redaction, and traversal guard', async () => {
    const home = path.join(tmp, 'home-mem-api');
    const appDir = path.join(tmp, 'agy-mem-api');
    const memDir = path.join(tmp, 'mem-api');
    fs.mkdirSync(path.join(memDir, 'user'), { recursive: true });
    fs.mkdirSync(path.join(memDir, 'feedback'), { recursive: true });
    fs.mkdirSync(path.join(memDir, 'inbox', '2026-12-17'), { recursive: true });
    const secret = 'sk-' + 'e'.repeat(24);
    fs.writeFileSync(path.join(memDir, 'user', 'user_style.md'), '---\ntype: user\ntitle: Style Guide\ndescription: Code formatting\n---\n\nKeep code clean. ' + secret, 'utf8');
    fs.writeFileSync(path.join(memDir, 'feedback', 'feedback_tests.md'), '---\ntype: feedback\ntitle: Test Policy\ndescription: Always verify commands\n---\n\nRun tests.', 'utf8');
    fs.writeFileSync(path.join(memDir, 'inbox', '2026-12-17', 'antigravity-notes.md'), [
      '## time=2026-12-17T02:00:00Z | agent=antigravity | role=director | task=sessmema',
      'project: orchestra-kit | conv: sessmema | toolSteps: 5',
      'ask: Show memory details',
      'outcome: Built read-only memory tab.',
    ].join('\n'), 'utf8');

    const env = { ORCHESTRA_KIT_HOME: home };
    emitEvent({ session: 'sessmema-1111', host: 'antigravity', kind: 'session.start', title: 'Show memory details' }, { env });
    emitEvent({ session: 'sessmema-1111', host: 'antigravity', kind: 'memory.activity', action: 'inject', target: 'MEMORY.md' }, { env });

    const hub = createHub({
      env,
      home,
      appDir,
      memoryDir: memDir,
      summaryRunner: async () => JSON.stringify({
        recordedToMemory: [{ topic: 'Memory Panel', detail: 'AI summarized', scope: 'inbox', sourceIds: ['inbox/2026-12-17/antigravity-notes.md#0'] }],
        crossAgentGuidance: ['Keep panel strictly read-only'],
        userProfile: { roleTags: ['Builder'], establishedPreferences: ['Always verify'], sessionSignals: ['Likes AI digest'] },
      }),
    });
    const panel = await startServer({ port: 0, token: 'mem-tok', version: '1.2.0', hub, env, pollMs: 100 });
    try {
      assert.equal((await fetch(`${panel.origin}/api/memory/overview`)).status, 401);
      assert.equal((await fetch(`${panel.origin}/api/memory/item?id=user/user_style.md`)).status, 401);
      assert.equal((await fetch(`${panel.origin}/api/memory/summarize`, { method: 'POST' })).status, 401);
      assert.equal((await fetch(`${panel.origin}/api/memory/sync`, { method: 'POST' })).status, 401);

      const syncRes = await fetch(`${panel.origin}/api/memory/sync`, {
        method: 'POST',
        headers: { 'x-sidecar-token': panel.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync' }),
      });
      assert.equal(syncRes.status, 200);
      const syncJson = await syncRes.json();
      assert.equal(syncJson.ok, true);

      const setupLocalRes = await fetch(`${panel.origin}/api/memory/sync`, {
        method: 'POST',
        headers: { 'x-sidecar-token': panel.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'setup', localOnly: true }),
      });
      assert.equal(setupLocalRes.status, 200);
      assert.equal((await setupLocalRes.json()).mode, 'local-only');

      const setupBadRes = await fetch(`${panel.origin}/api/memory/sync`, {
        method: 'POST',
        headers: { 'x-sidecar-token': panel.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'setup', remoteUrl: '' }),
      });
      assert.equal(setupBadRes.status, 400);

      const ovRes = await fetch(`${panel.origin}/api/memory/overview?session=sessmema-1111&type=user`, {
        headers: { 'x-sidecar-token': panel.token },
      });
      assert.equal(ovRes.status, 200);
      const ov = await ovRes.json();
      assert.equal(ov.available, true);
      assert.equal(ov.counts.curated, 2);
      assert.equal(ov.curated.length, 1);
      assert.equal(ov.curated[0].id, 'user/user_style.md');
      assert.equal(ov.sessionSummary.injected, true);
      assert.equal(ov.sessionSummary.capturedEntries.length, 1);
      assert.equal(ov.sessionDigest.mode, 'local');
      assert.equal(ov.sessionDigest.aiAvailable, true);
      assert.equal(ov.autoPromote.enabled, true);
      assert.equal(ov.autoPromote.mode, 'hybrid');
      assert.ok(ov.sync && ov.sync.repoName === 'UniversalMemory-OrchestraKitCreated');

      const sumRes = await fetch(`${panel.origin}/api/memory/summarize`, {
        method: 'POST',
        headers: { 'x-sidecar-token': panel.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ session: 'sessmema-1111', lang: 'en' }),
      });
      assert.equal(sumRes.status, 200);
      const sumJson = await sumRes.json();
      assert.equal(sumJson.ok, true);
      assert.equal(sumJson.digest.mode, 'ai');
      assert.equal(sumJson.digest.recordedToMemory[0].topic, 'Memory Panel');

      const ovAfter = await (await fetch(`${panel.origin}/api/memory/overview?session=sessmema-1111`, {
        headers: { 'x-sidecar-token': panel.token },
      })).json();
      assert.equal(ovAfter.sessionDigest.mode, 'ai');

      const itemRes = await fetch(`${panel.origin}/api/memory/item?id=${encodeURIComponent('user/user_style.md')}&token=${encodeURIComponent(panel.token)}`);
      assert.equal(itemRes.status, 200);
      const itemJson = await itemRes.json();
      assert.equal(itemJson.body.includes('eeee'), false);
      assert.ok(itemJson.body.includes('[redacted]'));

      const inbRes = await fetch(`${panel.origin}/api/memory/item?id=${encodeURIComponent('inbox/2026-12-17/antigravity-notes.md#0')}&token=${encodeURIComponent(panel.token)}`);
      assert.equal(inbRes.status, 200);
      assert.match((await inbRes.json()).body, /Built read-only memory tab/);

      const badRes = await fetch(`${panel.origin}/api/memory/item?id=${encodeURIComponent('../outside.md')}&token=${encodeURIComponent(panel.token)}`);
      assert.equal(badRes.status, 400);

      const missRes = await fetch(`${panel.origin}/api/memory/item?id=${encodeURIComponent('user/missing.md')}&token=${encodeURIComponent(panel.token)}`);
      assert.equal(missRes.status, 404);

      // Unverified POST /api/memory/sync setup MUST be blocked under Scheme 3 GitHub auth guard
      const badRemote = path.join(tmp, 'nonexistent-bare-remote.git');
      const unauthSetupRes = await fetch(`${panel.origin}/api/memory/sync`, {
        method: 'POST',
        headers: { 'x-sidecar-token': panel.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          action: 'setup',
          remoteUrl: badRemote,
          syncRole: 'primary',
        }),
      });
      assert.equal(unauthSetupRes.status, 400);
      const unauthSetupJson = await unauthSetupRes.json();
      assert.equal(unauthSetupJson.ok, false);
      assert.equal(unauthSetupJson.reason, 'github-auth-required');
      assert.equal(unauthSetupJson.verificationRequired, true);

      // Seed nonexistent local bare remote directly and verify sync failure records QC FAIL + BUG memory entry
      const seeded = setupSync({
        storeDir: memDir,
        env: { ...process.env, ...env },
        remoteUrl: badRemote,
        syncRole: 'primary',
      });
      assert.equal(seeded.ok, true);
      const syncFailRes = await fetch(`${panel.origin}/api/memory/sync`, {
        method: 'POST',
        headers: { 'x-sidecar-token': panel.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'sync' }),
      });
      assert.equal(syncFailRes.status, 200);
      const syncFailJson = await syncFailRes.json();
      assert.equal(syncFailJson.ok, false);
      assert.ok(syncFailJson.error);
      assert.equal(syncFailJson.qc?.verdict, 'FAIL');
      const bugItemId = syncFailJson.qc?.bugRecord?.itemId;
      assert.ok(bugItemId, 'expected BUG memory itemId on failed sync');

      // Overview exposes lastReport and /api/memory/item reads back the recorded BUG entry cleanly
      const ovAfterFail = await (await fetch(`${panel.origin}/api/memory/overview?session=sessmema-1111`, {
        headers: { 'x-sidecar-token': panel.token },
      })).json();
      assert.equal(ovAfterFail.sync?.lastReport?.qc?.verdict, 'FAIL');
      const bugReadRes = await fetch(`${panel.origin}/api/memory/item?id=${encodeURIComponent(bugItemId)}&token=${encodeURIComponent(panel.token)}`);
      assert.equal(bugReadRes.status, 200);
      assert.match((await bugReadRes.json()).body, /\[BUG\]\[memory-sync\]/);

      // Abrupt SSE socket close must clean up cleanly without crashing /healthz
      const abruptAc = new AbortController();
      const abruptStream = await fetch(`${panel.origin}/api/stream?session=sessmema-1111&token=${encodeURIComponent(panel.token)}`, {
        signal: abruptAc.signal,
      });
      assert.equal(abruptStream.status, 200);
      abruptAc.abort();
      await new Promise((r) => setTimeout(r, 250));
      const hAfter = await (await fetch(`${panel.origin}/healthz`)).json();
      assert.equal(hAfter.ok, true);
      assert.equal(hAfter.activeClients, 0);
    } finally {
      await panel.close();
    }
  });

  test('serves auth-guarded /api/appearance, tracks custom.css appearanceRev, and verifies v2.3.0 panel.html invariants', async () => {
    const vm = await import('node:vm');
    const home = path.join(tmp, 'home-appear-api');
    const appDir = path.join(tmp, 'agy-appear-api');
    const memDir = path.join(tmp, 'mem-appear-api');
    const env = { ORCHESTRA_KIT_HOME: home };
    const hub = createHub({ env, home, appDir, memoryDir: memDir });
    const panel = await startServer({ port: 0, token: 'app-tok', version: '2.3.0', hub, env, pollMs: 100 });
    try {
      assert.equal((await fetch(`${panel.origin}/api/appearance`)).status, 401);
      assert.equal((await fetch(`${panel.origin}/api/appearance`, { method: 'POST' })).status, 401);

      const get1 = await (await fetch(`${panel.origin}/api/appearance`, {
        headers: { 'x-sidecar-token': panel.token },
      })).json();
      assert.equal(get1.config.beamStyle, 'sweep');
      assert.equal(get1.config.currency, 'CNY');

      const post1 = await (await fetch(`${panel.origin}/api/appearance`, {
        method: 'POST',
        headers: { 'x-sidecar-token': panel.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ beamStyle: 'orbit', beamPalette: 'neon', beamSpeed: 1.5, currency: 'USD', customCssEnabled: true }),
      })).json();
      assert.equal(post1.config.beamStyle, 'orbit');
      assert.equal(post1.config.beamPalette, 'neon');
      assert.equal(post1.config.beamSpeed, 1.5);
      assert.equal(post1.config.currency, 'USD');

      const snap1 = await (await fetch(`${panel.origin}/api/snapshot`, {
        headers: { 'x-sidecar-token': panel.token },
      })).json();
      assert.equal(snap1.appearanceRev, post1.rev);

      const cssPath = path.join(home, 'custom.css');
      fs.writeFileSync(cssPath, '.st-brand-foot { opacity: 0.9; }\n', 'utf8');
      const future = new Date(Date.now() + 5000);
      fs.utimesSync(cssPath, future, future);

      const post2 = await (await fetch(`${panel.origin}/api/appearance`, {
        method: 'POST',
        headers: { 'x-sidecar-token': panel.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })).json();
      assert.notEqual(post2.rev, post1.rev);

      const resetRes = await (await fetch(`${panel.origin}/api/appearance`, {
        method: 'POST',
        headers: { 'x-sidecar-token': panel.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ reset: true }),
      })).json();
      assert.equal(resetRes.config.beamStyle, 'sweep');

      // Validate served panel.html invariants and JS syntax
      const html = await (await fetch(`${panel.origin}/`)).text();
      assert.ok(html.includes('id="st-user-custom-css"'));
      assert.ok(html.includes('tokens: true'));
      assert.ok(html.includes('tools: false'));
      assert.ok(!html.includes('preserveAspectRatio="none"'));
      assert.ok(html.includes('legendBotGraph'));
      assert.ok(html.includes('legendTokens'));
      assert.ok(html.includes('legendBeams'));
      assert.ok(html.includes('@container tok-sec (min-width: 496px)'));
      assert.ok(html.includes('max(145cqw, 145cqh)'));
      assert.ok(html.includes('pendingSnap'));
      assert.ok(html.includes('html[data-st-paused="true"] .st-tok-drop-ring'));
      assert.ok(html.includes('--st-tok-cache: #059669'));
      assert.ok(html.includes('tokCtxOpen = false'));
      assert.ok(html.includes('st-prog-steps'));
      assert.ok(html.includes('st-tl-card'));
      assert.ok(html.includes('st-mode-badge'));
      assert.ok(html.includes('--st-mode-review: #92400e'));
      assert.ok(html.includes('--st-mode-exec: #115e59'));
      assert.ok(html.includes('--st-mode-plan: #a5b4fc'));
      assert.ok(html.includes('aria-pressed'));
      assert.ok(html.includes('st-xs-alert'));
      assert.ok(html.includes('st-bot-scope-seg'));
      assert.ok(html.includes('st-inb-bar-l1'));
      assert.ok(html.includes('st-inb-card'));
      assert.match(html, /\.st-inb-date\s*\{[^}]*white-space:\s*nowrap/);
      assert.ok(html.includes('legendToolsProg'));
      assert.ok(html.includes('legendInbox'));
      assert.ok(html.includes('legBotHist'));
      assert.ok(html.includes('legTokFree'));
      assert.ok(html.includes('st-inb-card-btn'));
      assert.ok(html.includes('--st-tint-accent-fg'));
      assert.ok(html.includes('st-cap-right'));
      assert.ok(html.includes('sessionAutoFollow'));
      assert.ok(html.includes('window.sidecar.conversationId'));
      assert.ok(html.includes('__ANTIGRAVITY_SIDECAR_CONFIG__'));
      assert.ok(html.includes("params.get('conversationId')"));
      const scrollIdx = html.indexOf('var prevInbScroll =');
      const fragIdx = html.indexOf('var frag = document.createDocumentFragment();');
      assert.ok(scrollIdx > 0 && fragIdx > scrollIdx, 'prevInbScroll must be read before frag assembly');

      const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
      assert.ok(scripts.length >= 1);
      new vm.Script(scripts[scripts.length - 1][1]);
    } finally {
      await panel.close();
    }
  });

  test('hub.list() suppresses stale running bots and reports phase stale after staleAfterMs', () => {
    const tmpRoot = makeTempDir('ok-hub-stale-');
    try {
      const env = { ORCHESTRA_KIT_HOME: path.join(tmpRoot, 'kit') };
      const evDir = path.join(env.ORCHESTRA_KIT_HOME, 'telemetry', 'events', 'codex');
      fs.mkdirSync(evDir, { recursive: true });
      const t0 = Date.parse('2026-12-29T01:00:00Z');
      fs.writeFileSync(path.join(evDir, 's-stale.ndjson'), [
        JSON.stringify({ v: 1, ts: new Date(t0).toISOString(), session: 's-stale', host: 'codex', kind: 'session.start', title: 'Stale Run' }),
        JSON.stringify({ v: 1, ts: new Date(t0 + 1000).toISOString(), session: 's-stale', host: 'codex', kind: 'bot.start', id: 'b1', role: 'W' }),
      ].join('\n') + '\n', 'utf8');

      let clock = t0 + 10_000;
      const hub = createHub({
        env,
        home: env.ORCHESTRA_KIT_HOME,
        hostScope: 'codex',
        memoryDir: path.join(tmpRoot, 'no-mem'),
        codexDir: path.join(tmpRoot, 'no-codex'),
        staleAfterMs: 60_000,
        now: () => clock,
      });

      const live = hub.list().find((s) => s.id === 's-stale');
      assert.equal(live.activeBots, 1);
      assert.equal(live.phase, 'running');

      clock = t0 + 120_000;
      const stale = hub.list().find((s) => s.id === 's-stale');
      assert.equal(stale.activeBots, 0);
      assert.equal(stale.phase, 'stale');
    } finally {
      removeDir(tmpRoot);
    }
  });
});
