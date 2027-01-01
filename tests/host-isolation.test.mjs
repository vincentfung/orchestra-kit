import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { createHub } from '../lib/dispatch-hub/hub.mjs';
import { startServer } from '../lib/dispatch-hub/server.mjs';
import { defaultSession, emitEvent, eventsDir, hubLockPath } from '../lib/dispatch-hub/store.mjs';
import { createMcpHandler } from '../lib/mcp/server.mjs';
import { codexTranscriptPath } from '../lib/adapters/transcripts/codex.mjs';
import { zcodeTranscriptPath } from '../lib/adapters/transcripts/zcode.mjs';
import { transcriptPath } from '../lib/dispatch-hub/antigravity.mjs';
import { ensureHostPanel } from '../scripts/panel.mjs';
import { acquireLock, releaseLock, runAutoPromote } from '../skills/team-memory/scripts/auto-promote.mjs';
import { runChecks } from '../scripts/check-bundle.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('host-iso-test-');
});

after(() => removeDir(tmp));

function httpGet(port, pathname, token) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { 'x-sidecar-token': token } },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { body += c; });
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(body) }));
      },
    );
    req.on('error', reject);
    req.end();
  });
}

describe('strict per-host panel isolation & multi-host concurrency', () => {
  test('isolates sessions, transcripts, events, and server ingestion strictly per hostScope', async () => {
    const home = path.join(tmp, 'home');
    const appDir = path.join(tmp, 'agy');
    const codexDir = path.join(tmp, 'codex-sessions');
    const zcodeDir = path.join(tmp, 'zcode-rollout');
    const dshDir = path.join(tmp, 'dsh-sessions');
    const memDir = path.join(tmp, 'mem');
    const env = { ORCHESTRA_KIT_HOME: home, SHARED_MEMORY_DIR: memDir };

    // 1. Antigravity transcript
    const agyFile = transcriptPath(appDir, 'agy-sess-1');
    fs.mkdirSync(path.dirname(agyFile), { recursive: true });
    fs.writeFileSync(agyFile, `${JSON.stringify({
      type: 'USER_INPUT',
      created_at: '2026-12-17T10:00:00Z',
      content: '<USER_REQUEST>Antigravity task</USER_REQUEST>',
    })}\n`, 'utf8');

    // 2. Codex transcript (real rollout-<ts>-<uuid>.jsonl layout)
    const cdxId = '01a27d75-3f60-7c50-b99d-cb7f9d147242';
    const cdxFile = path.join(codexDir, '2026', '12', '17', `rollout-2026-12-17T10-00-00-${cdxId}.jsonl`);
    fs.mkdirSync(path.dirname(cdxFile), { recursive: true });
    fs.writeFileSync(cdxFile, [
      JSON.stringify({ timestamp: '2026-12-17T10:00:00Z', type: 'session_meta', payload: { id: cdxId, cwd: '/repo/a' } }),
      JSON.stringify({ timestamp: '2026-12-17T10:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Codex isolated task' }] } }),
    ].join('\n') + '\n', 'utf8');

    // 3. Zcode rollout
    const zcFile = zcodeTranscriptPath(zcodeDir, 'sess_zcode1');
    fs.mkdirSync(path.dirname(zcFile), { recursive: true });
    fs.writeFileSync(zcFile, `${JSON.stringify({
      type: 'model_io',
      sessionId: 'sess_zcode1',
      startedAt: '2026-12-17T10:00:00Z',
      completedAt: '2026-12-17T10:00:01Z',
      durationMs: 120,
      model: { modelId: 'glm-4.7' },
      request: { messages: [{ role: 'user', content: 'Zcode isolated task' }] },
      response: { finishReason: 'stop', text: 'Done', toolCalls: [], usage: { inputTokens: 10, outputTokens: 5 } },
    })}\n`, 'utf8');

    // 4. DSH event stream + cross-agent shared memory inbox
    emitEvent({ session: 'dsh-sess-1', host: 'dsh', kind: 'session.start', title: 'DSH isolated task' }, { env, hostScope: 'dsh' });
    assert.ok(fs.existsSync(path.join(eventsDir(env, 'dsh'), 'dsh-sess-1.ndjson')));

    fs.mkdirSync(path.join(memDir, 'user'), { recursive: true });
    fs.mkdirSync(path.join(memDir, 'inbox', '2026-12-17'), { recursive: true });
    fs.writeFileSync(path.join(memDir, 'user', 'pref.md'), '---\ntype: user\ntitle: Shared Pref\n---\nAlways test.\n', 'utf8');
    fs.writeFileSync(path.join(memDir, 'inbox', '2026-12-17', 'notes.md'), [
      '## time=2026-12-17T10:00:00Z | agent=codex | role=director | task=01a27d75',
      'note for codex session',
      '',
      '## time=2026-12-17T10:01:00Z | agent=zcode | role=director | task=01a27d75',
      'foreign zcode note with matching short prefix must be excluded in codex session view',
      '',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(memDir, 'inbox', '2026-12-17', 'plain-note.md'), [
      '---',
      'title: Unattributed note',
      '---',
      'conv: 01a27d75',
      'unattributed empty-agent note must also be excluded under strict hostScope',
      '',
    ].join('\n'), 'utf8');

    const commonHubOpts = { env, home, appDir, codexDir, zcodeDir, dshDir, memoryDir: memDir };
    const hubs = {
      antigravity: createHub({ ...commonHubOpts, hostScope: 'antigravity' }),
      codex: createHub({ ...commonHubOpts, hostScope: 'codex' }),
      zcode: createHub({ ...commonHubOpts, hostScope: 'zcode' }),
      dsh: createHub({ ...commonHubOpts, hostScope: 'dsh' }),
    };

    assert.deepEqual(hubs.antigravity.list().map((s) => s.id), ['agy-sess-1']);
    assert.deepEqual(hubs.codex.list().map((s) => s.id), [cdxId]);
    assert.deepEqual(hubs.zcode.list().map((s) => s.id), ['sess_zcode1']);
    assert.deepEqual(hubs.dsh.list().map((s) => s.id), ['dsh-sess-1']);

    // Memory -> Session tab & summarizeMemory captures stay strictly isolated to codex
    const cdxMem = hubs.codex.memoryOverview(cdxId);
    assert.equal(cdxMem.counts.curated, 1);
    assert.equal(cdxMem.inbox.length, 3);
    assert.equal(cdxMem.sessionSummary.capturedEntries.length, 1);
    assert.equal(cdxMem.sessionSummary.capturedEntries[0].agent, 'codex');

    const cdxDigestRes = await hubs.codex.summarizeMemory(cdxId, { force: true, lang: 'en' });
    assert.equal(cdxDigestRes.digest.recordedToMemory.length, 1);
    assert.match(cdxDigestRes.digest.recordedToMemory[0].detail, /note for codex session/);

    // Server /api/events rejects foreign host injection when hostScope='codex'
    const srv = await startServer({ port: 0, token: 'tok-cdx', hostScope: 'codex', hub: hubs.codex, env });
    try {
      const h = await httpGet(srv.port, '/healthz', 'tok-cdx');
      assert.equal(h.body.hostScope, 'codex');

      const postRes = await fetch(`${srv.origin}/api/events?token=tok-cdx`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify([
          { session: cdxId, host: 'zcode', kind: 'note', text: 'must reject foreign host' },
          { session: cdxId, kind: 'note', text: 'accepted & stamped codex' },
        ]),
      });
      assert.equal(postRes.status, 202);
      assert.deepEqual(await postRes.json(), { accepted: 1, rejected: 1 });
      assert.equal(hubs.codex.snapshot(cdxId).notes.at(-1).text, 'accepted & stamped codex');
    } finally {
      await srv.close();
    }
  });

  test('ensureHostPanel keeps separate hub-<host>.lock per host and reuses same host panel', async () => {
    const home = path.join(tmp, 'home-locks');
    const env = { ORCHESTRA_KIT_HOME: home, ORCHESTRA_KIT_NO_SCHEDULER: '1' };

    const pCodex = await ensureHostPanel({ hostScope: 'codex', env, reuse: false });
    const pZcode = await ensureHostPanel({ hostScope: 'zcode', env, reuse: false });
    try {
      assert.notEqual(pCodex.port, pZcode.port);
      assert.ok(fs.existsSync(hubLockPath(env, 'codex')));
      assert.ok(fs.existsSync(hubLockPath(env, 'zcode')));

      const reusedCodex = await ensureHostPanel({ hostScope: 'codex', env, reuse: true });
      assert.equal(reusedCodex.reused, true);
      assert.equal(reusedCodex.port, pCodex.port);
    } finally {
      await pCodex.close();
      await pZcode.close();
    }
  });

  test('auto-promote acquires lock before cooldown checks to avoid concurrent multi-host races', async () => {
    const mem = path.join(tmp, 'mem-lock-race');
    const st = path.join(tmp, 'state-lock-race');
    fs.mkdirSync(path.join(mem, 'inbox', '2026-12-17'), { recursive: true });
    fs.writeFileSync(path.join(mem, 'MEMORY.md'), '# Memory Index\n', 'utf8');
    fs.writeFileSync(path.join(mem, 'inbox', '2026-12-17', 'codex-notes.md'), '## time=2026-12-17T10:00:00Z | agent=codex | role=director | task=s1\nnote\n', 'utf8');

    const lock = acquireLock(mem);
    assert.ok(lock);
    try {
      const res = await runAutoPromote({ storeDir: mem, stateDir: st, trigger: 'stop', sessionId: 's1', force: false });
      assert.equal(res.skipped, 'locked');
    } finally {
      releaseLock(lock);
    }
  });

  test('check-bundle catches escaped Windows personal paths inside .mjs literals', () => {
    const fakeRoot = path.join(tmp, 'fake-repo-check');
    fs.mkdirSync(path.join(fakeRoot, 'tests'), { recursive: true });
    const escapedWinPath = ['C:', 'Users', 'johndoe', 'secret'].join('\\\\');
    fs.writeFileSync(path.join(fakeRoot, 'tests', 'sample.test.mjs'), `const p = '${escapedWinPath}';\n`, 'utf8');
    const errs = runChecks(fakeRoot);
    assert.ok(errs.some((e) => e.includes('tests/sample.test.mjs: contains a personal filesystem path')));
  });

  test('links Codex parent-child rollouts, hides child from list, rolls up child tools, and reconciles default board events', () => {
    const home = path.join(tmp, 'home-codex-pc');
    const codexDir = path.join(tmp, 'codex-pc-sessions');
    const memDir = path.join(tmp, 'mem-codex-pc');
    const env = { ORCHESTRA_KIT_HOME: home, SHARED_MEMORY_DIR: memDir };

    const parentId = '019e201e-4b3a-7443-b36f-5ed1d25ba0d6';
    const childId = '01a2a5fa-c576-7760-a826-f837a00c1b66';
    const dayDir = path.join(codexDir, '2026', '12', '24');
    fs.mkdirSync(dayDir, { recursive: true });

    fs.writeFileSync(path.join(dayDir, `rollout-2026-12-24T02-55-00-${parentId}.jsonl`), [
      JSON.stringify({ timestamp: '2026-12-24T02:55:00Z', type: 'session_meta', payload: { id: parentId, cwd: '/repo/his', model: 'gpt-6.3-astra', context_window: 258400 } }),
      JSON.stringify({ timestamp: '2026-12-24T02:55:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Parallel clinical review' }] } }),
      JSON.stringify({ timestamp: '2026-12-24T02:56:00Z', type: 'world_state', state: { environments: { subagents: `- ${childId}: Lovelace` } } }),
    ].join('\n') + '\n', 'utf8');

    fs.writeFileSync(path.join(dayDir, `rollout-2026-12-24T02-56-00-${childId}.jsonl`), [
      JSON.stringify({
        timestamp: '2026-12-24T02:56:00Z',
        type: 'session_meta',
        payload: {
          id: childId,
          session_id: parentId,
          parent_thread_id: parentId,
          cwd: '/repo/his',
          thread_source: 'subagent',
          agent_nickname: 'Lovelace',
          agent_role: 'worker',
          context_window: 258400,
        },
      }),
      JSON.stringify({ timestamp: '2026-12-24T02:56:05Z', type: 'event_msg', payload: { type: 'task_started', model_context_window: 258400 } }),
      JSON.stringify({
        timestamp: '2026-12-24T02:56:10Z',
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'CommandExecution', id: 'c_qc', command: ['node', 'test-qc.cjs'], exit_code: 0 } },
      }),
      JSON.stringify({
        timestamp: '2026-12-24T02:56:12Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 12000, cached_input_tokens: 10000, output_tokens: 920, total_tokens: 12920 } } },
      }),
      JSON.stringify({
        timestamp: '2026-12-24T02:56:15Z',
        type: 'event_msg',
        payload: { type: 'task_complete', last_agent_message: 'T3 QC passed all 10 tests.' },
      }),
    ].join('\n') + '\n', 'utf8');

    // Legacy board snapshot landed in default.ndjson
    emitEvent({
      session: 'default',
      host: 'codex',
      kind: 'board.snapshot',
      ts: '2026-12-24T02:57:00Z',
      goal: 'HIS V6.0',
      tasks: [{ id: 'T3', title: 'QC tests', status: 'done', role: 'worker', tier: 'standard', owner: 'Lovelace' }],
    }, { env, hostScope: 'codex' });

    const hub = createHub({ env, home, codexDir, memoryDir: memDir, hostScope: 'codex' });
    const list = hub.list();
    assert.deepEqual(list.map((s) => s.id), [parentId]);

    const snap = hub.snapshot(parentId);
    assert.equal(snap.board.goal, 'HIS V6.0');
    assert.equal(snap.progress.total, 1);
    assert.equal(snap.progress.done, 1);
    assert.equal(snap.progress.percent, 100);
    assert.equal(snap.bots.length, 1);
    assert.equal(snap.bots[0].role, 'Lovelace');
    assert.equal(snap.bots[0].status, 'done');
    assert.equal(snap.bots[0].contextWindow, 258400);
    assert.equal(snap.bots[0].contextPercent, 5);
    assert.equal(snap.bots[0].boardTaskId, 'T3');
    assert.equal(snap.botSummary.done, 1);
    assert.equal(snap.botSummary.toolCount, 1);
    assert.ok(snap.tools.recent.some((t) => t.name === 'shell' && t.bot === 'Lovelace'));
  });

  test('hub.list exposes activeBots, keeps phase running, and bubbles child activity ahead of idle sessions', () => {
    const root = path.join(tmp, 'bubble-host');
    const env = { ORCHESTRA_KIT_HOME: path.join(root, 'home') };
    const home = env.ORCHESTRA_KIT_HOME;
    const appDir = path.join(root, 'agy');
    const memDir = path.join(root, 'mem');
    const pLogs = path.join(appDir, 'brain', 'sess-parent', '.system_generated', 'logs');
    const cLogs = path.join(appDir, 'brain', 'sess-child', '.system_generated', 'logs');
    fs.mkdirSync(pLogs, { recursive: true });
    fs.mkdirSync(cLogs, { recursive: true });

    fs.writeFileSync(path.join(pLogs, 'transcript.jsonl'), [
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-29T01:00:00Z', content: '<USER_REQUEST>Run QA bots</USER_REQUEST>' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: '2026-12-29T01:00:01Z', tool_calls: [{ name: 'invoke_subagent', args: { Role: 'QA Bot', TypeName: 'research', Prompt: 'test' } }] }),
      JSON.stringify({ step_index: 3, type: 'GENERIC', created_at: '2026-12-29T01:00:02Z', content: 'Launched 11111111-2222-3333-4444-555555555555' }),
      JSON.stringify({ step_index: 4, type: 'PLANNER_RESPONSE', created_at: '2026-12-29T01:00:03Z', tool_calls: [] }),
    ].join('\n') + '\n');
    const realChildDir = path.join(appDir, 'brain', '11111111-2222-3333-4444-555555555555', '.system_generated', 'logs');
    fs.mkdirSync(realChildDir, { recursive: true });
    fs.writeFileSync(path.join(realChildDir, 'transcript.jsonl'), JSON.stringify({
      step_index: 1, type: 'USER_INPUT', created_at: '2026-12-29T01:05:00Z', content: 'child running',
    }) + '\n');

    emitEvent({ session: 'sess-other', host: 'antigravity', kind: 'session.start', title: 'Idle newer other', ts: '2026-12-29T01:02:00Z' }, { env, hostScope: 'antigravity' });
    emitEvent({ session: 'sess-other', host: 'antigravity', kind: 'session.phase', phase: 'idle', ts: '2026-12-29T01:02:01Z' }, { env, hostScope: 'antigravity' });

    const hub = createHub({
      env,
      home,
      appDir,
      memoryDir: memDir,
      hostScope: 'antigravity',
      now: () => Date.parse('2026-12-29T01:06:00Z'),
    });
    const list = hub.list();
    assert.equal(list[0].id, 'sess-parent');
    assert.equal(list[0].activeBots, 1);
    assert.equal(list[0].phase, 'running');
    assert.equal(list[1].id, 'sess-other');
    assert.equal(list[1].activeBots, 0);
  });

  test('hub aggregates Zcode sess_subagent_ child rollout into parent session and hides child from list', () => {
    const root = path.join(tmp, 'zcode-child-agg');
    const env = { ORCHESTRA_KIT_HOME: path.join(root, 'home') };
    const zcodeDir = path.join(root, 'zcode-rollout');
    fs.mkdirSync(zcodeDir, { recursive: true });
    const nowIso = '2026-12-29T06:00:00.000Z';
    fs.writeFileSync(path.join(zcodeDir, 'model-io-sess_parent_01.jsonl'), JSON.stringify({
      type: 'model_io',
      sessionId: 'sess_parent_01',
      startedAt: nowIso,
      completedAt: nowIso,
      request: { messages: [{ role: 'user', content: 'Parent task' }] },
      response: { finishReason: 'stop', modelId: 'glm-4.7', usage: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20 } },
    }) + '\n');
    fs.writeFileSync(path.join(zcodeDir, 'model-io-sess_subagent_c1.jsonl'), JSON.stringify({
      type: 'model_io',
      sessionId: 'sess_subagent_c1',
      parentSessionId: 'sess_parent_01',
      agentName: 'AuditChild',
      subagentType: 'reviewer',
      startedAt: nowIso,
      completedAt: nowIso,
      request: { messages: [{ role: 'user', content: 'Child audit' }] },
      response: { finishReason: 'stop', modelId: 'glm-4.7', usage: { inputTokens: 300, cacheReadTokens: 0, outputTokens: 50 } },
    }) + '\n');

    const hub = createHub({
      env,
      home: env.ORCHESTRA_KIT_HOME,
      zcodeDir,
      memoryDir: path.join(root, 'no-mem'),
      hostScope: 'zcode',
      now: () => Date.parse('2026-12-29T06:00:10.000Z'),
    });
    const list = hub.list();
    assert.deepEqual(list.map((s) => s.id), ['sess_parent_01']);
    const snap = hub.snapshot('sess_parent_01');
    assert.equal(snap.bots.length, 1);
    assert.equal(snap.bots[0].role, 'AuditChild');
    assert.equal(snap.bots[0].totalTokens, 350);
  });

  test('hub follows Codex desktop-last-route-v1 focus immediately without waiting for discoverEveryMs', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const root = path.join(tmp, 'codex-focus-hub');
    const env = { ORCHESTRA_KIT_HOME: path.join(root, 'home') };
    const codexHome = path.join(root, 'codex');
    const codexDir = path.join(codexHome, 'sessions');
    fs.mkdirSync(codexDir, { recursive: true });

    const idA = '019e201e-4b3a-7443-b36f-5ed1d25ba0d6';
    const idB = '01a2c0e0-49e0-7460-9b1a-8f749af27959';
    const fA = path.join(codexDir, `rollout-a-${idA}.jsonl`);
    const fB = path.join(codexDir, `rollout-b-${idB}.jsonl`);
    fs.writeFileSync(fA, [
      JSON.stringify({ timestamp: '2026-12-29T08:20:00Z', type: 'session_meta', payload: { id: idA, cwd: '/proj-a' } }),
      JSON.stringify({ timestamp: '2026-12-29T08:20:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: 'Newer Thread A' } }),
    ].join('\n') + '\n');
    fs.writeFileSync(fB, [
      JSON.stringify({ timestamp: '2026-12-29T08:00:00Z', type: 'session_meta', payload: { id: idB, cwd: '/proj-b' } }),
      JSON.stringify({ timestamp: '2026-12-29T08:00:01Z', type: 'response_item', payload: { type: 'message', role: 'user', content: 'Older Thread B' } }),
    ].join('\n') + '\n');

    const gsDb = path.join(codexHome, '.codex-global-state.sqlite');
    const db = new DatabaseSync(gsDb);
    db.exec('CREATE TABLE settings (scope TEXT, key TEXT, value TEXT);');
    db.prepare('INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)').run(
      'global',
      'desktop-last-route-v1',
      JSON.stringify({ route: `/local/${idB}` }),
    );
    db.close();

    let clock = Date.parse('2026-12-29T08:21:00Z');
    const hub = createHub({
      env,
      home: env.ORCHESTRA_KIT_HOME,
      codexDir,
      memoryDir: path.join(root, 'no-mem'),
      hostScope: 'codex',
      discoverEveryMs: 60_000,
      now: () => clock,
    });

    const snap1 = hub.snapshot('');
    assert.equal(snap1.session.id, idB);
    assert.equal(snap1.focusedSessionId, idB);
    assert.equal(hub.list().find((s) => s.id === idB).focused, true);

    // Switch sidebar focus to A without advancing clock past discoverEveryMs
    const db2 = new DatabaseSync(gsDb);
    db2.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
      JSON.stringify({ route: `/local/${idA}` }),
      'desktop-last-route-v1',
    );
    db2.close();
    const bump = new Date(Date.now() + 2000);
    fs.utimesSync(gsDb, bump, bump);
    clock += 500;

    const snap2 = hub.snapshot('');
    assert.equal(snap2.session.id, idA);
    assert.equal(snap2.focusedSessionId, idA);
  });

  test('hub loads Antigravity explicit older conversation on demand and follows Zcode/DSH active-sessions hints', () => {
    const root = path.join(tmp, 'multi-focus-hub');
    const env = { ORCHESTRA_KIT_HOME: path.join(root, 'home') };
    const home = env.ORCHESTRA_KIT_HOME;
    const appDir = path.join(root, 'agy');
    const oldId = '22222222-3333-4444-5555-666666666666';
    const newId = '77777777-8888-9999-aaaa-bbbbbbbbbbbb';
    for (const [id, ask, mtime] of [
      [oldId, 'Older AGY session', 1000],
      [newId, 'Newer AGY session', 5000],
    ]) {
      const logDir = path.join(appDir, 'brain', id, '.system_generated', 'logs');
      fs.mkdirSync(logDir, { recursive: true });
      const f = path.join(logDir, 'transcript.jsonl');
      fs.writeFileSync(f, JSON.stringify({
        step_index: 1, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-12-29T06:00:00Z', content: `<USER_REQUEST>${ask}</USER_REQUEST>`,
      }) + '\n');
      fs.utimesSync(f, new Date(mtime), new Date(mtime));
    }
    const agyHub = createHub({
      env, home, appDir, memoryDir: path.join(root, 'no-mem'), hostScope: 'antigravity', maxSessions: 1,
      now: () => Date.parse('2026-12-29T06:01:00Z'),
    });
    assert.equal(agyHub.snapshot(oldId).session.id, oldId);
    assert.equal(agyHub.snapshot(oldId).session.title, 'Older AGY session');

    // Zcode active-sessions-zcode.json hint
    const zcodeDir = path.join(root, 'zcode-rollout');
    fs.mkdirSync(zcodeDir, { recursive: true });
    const nowMs = Date.parse('2026-12-29T06:01:00Z');
    const nowIso = new Date(nowMs - 5000).toISOString();
    fs.writeFileSync(path.join(zcodeDir, 'model-io-sess_z_old.jsonl'), JSON.stringify({
      sessionId: 'sess_z_old', startedAt: nowIso, completedAt: nowIso,
      request: { messages: [{ role: 'user', content: 'Old Zcode' }] }, response: { finishReason: 'stop' },
    }) + '\n');
    const fZNew = path.join(zcodeDir, 'model-io-sess_z_new.jsonl');
    fs.writeFileSync(fZNew, JSON.stringify({
      sessionId: 'sess_z_new', startedAt: nowIso, completedAt: nowIso,
      request: { messages: [{ role: 'user', content: 'New Zcode' }] }, response: { finishReason: 'stop' },
    }) + '\n');
    fs.utimesSync(fZNew, new Date(nowMs), new Date(nowMs));
    fs.mkdirSync(path.join(home, 'telemetry'), { recursive: true });
    fs.writeFileSync(path.join(home, 'telemetry', 'active-sessions-zcode.json'), JSON.stringify({
      latest: { session: 'sess_z_old', ts: nowMs - 1000 },
    }));
    const zHub = createHub({
      env, home, zcodeDir, memoryDir: path.join(root, 'no-mem'), hostScope: 'zcode', now: () => nowMs,
    });
    assert.equal(zHub.snapshot('').session.id, 'sess_z_old');
    assert.equal(zHub.snapshot('').focusedSessionId, 'sess_z_old');
  });

  test('defaultSession, emitEvent, and createMcpHandler strictly isolate session env vars by hostScope', async () => {
    const home = path.join(tmp, 'mixed-env-home');
    const mixedEnv = {
      ORCHESTRA_KIT_HOME: home,
      ANTIGRAVITY_CONVERSATION_ID: 'agy-conv-1',
      CODEX_THREAD_ID: 'codex-thread-2',
      ZCODE_SESSION_ID: 'zcode-sess-3',
      DSH_SESSION_ID: 'dsh-sess-4',
    };

    assert.equal(defaultSession(mixedEnv, 'antigravity'), 'agy-conv-1');
    assert.equal(defaultSession(mixedEnv, 'codex'), 'codex-thread-2');
    assert.equal(defaultSession(mixedEnv, 'zcode'), 'zcode-sess-3');
    assert.equal(defaultSession(mixedEnv, 'dsh'), 'dsh-sess-4');

    // Missing host-specific env must NOT leak Antigravity's ID into codex/zcode/dsh
    const onlyAgy = {
      ORCHESTRA_KIT_HOME: home,
      ANTIGRAVITY_CONVERSATION_ID: 'agy-only-99',
    };
    assert.equal(defaultSession(onlyAgy, 'codex'), 'default');
    assert.equal(defaultSession(onlyAgy, 'zcode'), 'default');
    assert.equal(defaultSession(onlyAgy, 'dsh'), 'default');
    assert.equal(defaultSession(onlyAgy, 'antigravity'), 'agy-only-99');

    const evCodex = emitEvent({ kind: 'note', text: 'scoped' }, { env: mixedEnv, hostScope: 'codex' });
    assert.equal(evCodex.session, 'codex-thread-2');
    assert.equal(evCodex.host, 'codex');

    const evDshFallback = emitEvent({ kind: 'note', text: 'no-leak' }, { env: onlyAgy, hostScope: 'dsh' });
    assert.equal(evDshFallback.session, 'default');
    assert.equal(evDshFallback.host, 'dsh');

    const dshMcp = createMcpHandler({ hostScope: 'dsh', env: mixedEnv });
    const callRes = await dshMcp({
      jsonrpc: '2.0',
      id: 'iso-1',
      method: 'tools/call',
      params: { name: 'orchestra_emit_event', arguments: { kind: 'note', payload: { text: 'mcp-iso' } } },
    });
    const parsed = JSON.parse(callRes.result.content[0].text);
    assert.equal(parsed.ok, true);
    assert.ok(fs.existsSync(path.join(eventsDir(mixedEnv, 'dsh'), 'dsh-sess-4.ndjson')));
    assert.equal(fs.existsSync(path.join(eventsDir(mixedEnv, 'dsh'), 'agy-conv-1.ndjson')), false);
  });
});
