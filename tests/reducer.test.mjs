// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, buildSnapshot, classifyBotLayer, createState, estimateContextWindow, shortModelLabel } from '../lib/dispatch-hub/reducer.mjs';
import { normalizeEvent } from '../lib/dispatch-hub/schema.mjs';

const ev = (raw) => normalizeEvent({ ts: '2026-01-01T00:00:10Z', session: 's1', ...raw });

function fold(events, now = Date.parse('2026-01-01T00:00:30Z')) {
  const state = createState('s1');
  for (const e of events) applyEvent(state, ev(e));
  return buildSnapshot(state, { now });
}

describe('reducer', () => {
  test('plan progress counts done and skipped as complete', () => {
    const snap = fold([
      { kind: 'plan.update', items: [{ title: 'a', status: 'done' }, { title: 'b', status: 'running' }, { title: 'c', status: 'skipped' }, { title: 'd', status: 'pending' }] },
      { kind: 'plan.focus', text: 'working on b' },
    ]);
    assert.equal(snap.progress.total, 4);
    assert.equal(snap.progress.done, 2);
    assert.equal(snap.progress.percent, 50);
    assert.equal(snap.progress.running, 1);
    assert.equal(snap.progress.focus, 'working on b');
  });

  test('tool lifecycle: running, ok, error, quiet tools hidden from lists', () => {
    const snap = fold([
      { kind: 'tool.start', id: 't1', name: 'read_file', summary: 'a.txt', ts: '2026-01-01T00:00:10Z' },
      { kind: 'tool.end', id: 't1', ok: true, ts: '2026-01-01T00:00:12Z' },
      { kind: 'tool.start', id: 't2', name: 'run_command', summary: 'npm test', ts: '2026-01-01T00:00:13Z' },
      { kind: 'tool.end', id: 't2', ok: false, ts: '2026-01-01T00:00:14Z' },
      { kind: 'tool.start', id: 't3', name: 'run_command', summary: 'long job', ts: '2026-01-01T00:00:20Z' },
      { kind: 'tool.start', id: 't4', name: 'update_steps', quiet: true, ts: '2026-01-01T00:00:21Z' },
    ]);
    assert.equal(snap.tools.total, 4);
    assert.equal(snap.tools.errors, 1);
    assert.equal(snap.tools.running.length, 1);
    assert.equal(snap.tools.running[0].id, 't3');
    assert.equal(snap.tools.running[0].elapsedMs, 10_000);
    assert.deepEqual(snap.tools.recent.map((x) => x.id), ['t2', 't1']);
    assert.equal(snap.tools.recent[1].ms, 2000);
    assert.equal(snap.tools.top[0].name, 'run_command');
  });

  test('bots start, end and sort running first', () => {
    const snap = fold([
      { kind: 'bot.start', id: 'b1', role: 'Reviewer', type: 'team-reviewer', ts: '2026-01-01T00:00:01Z' },
      { kind: 'bot.start', id: 'b2', role: 'Worker', type: 'self', ts: '2026-01-01T00:00:05Z' },
      { kind: 'bot.end', id: 'b1', ok: true, ts: '2026-01-01T00:00:09Z' },
    ]);
    assert.deepEqual(snap.bots.map((b) => [b.id, b.status]), [['b2', 'running'], ['b1', 'done']]);
    assert.equal(snap.bots[1].durationMs, 8000);
  });

  test('usage totals and per-model split accumulate', () => {
    const snap = fold([
      { kind: 'usage', model: 'm1', input: 100, cacheRead: 50, output: 10 },
      { kind: 'usage', model: 'm1', input: 20, cacheRead: 0, output: 5 },
    ]);
    assert.equal(snap.usage.requests, 2);
    assert.equal(snap.usage.input, 120);
    assert.equal(snap.usage.models.m1.output, 15);
  });

  test('phase becomes stale after a quiet period while running', () => {
    const snap = fold([{ kind: 'session.phase', phase: 'running', ts: '2026-01-01T00:00:00Z' }], Date.parse('2026-01-01T00:10:00Z'));
    assert.equal(snap.session.phase, 'stale');
    const fresh = fold([{ kind: 'session.phase', phase: 'running', ts: '2026-01-01T00:00:00Z' }], Date.parse('2026-01-01T00:00:20Z'));
    assert.equal(fresh.session.phase, 'running');
  });

  test('board snapshot replaces the previous board', () => {
    const snap = fold([
      { kind: 'board.snapshot', goal: 'g', tasks: [{ id: 'T1', title: 'one', status: 'doing' }] },
      { kind: 'board.snapshot', goal: 'g2', tasks: [{ id: 'T1', title: 'one', status: 'done' }, { id: 'T2', title: 'two', status: 'todo' }] },
    ]);
    assert.equal(snap.board.goal, 'g2');
    assert.equal(snap.board.tasks.length, 2);
  });

  test('tool history is bounded', () => {
    const events = [];
    for (let i = 0; i < 260; i += 1) events.push({ kind: 'tool.start', id: `t${i}`, name: 'x' });
    const state = createState('s1');
    for (const e of events) applyEvent(state, ev(e));
    assert.ok(state.tools.byId.size <= 200);
    assert.equal(state.tools.total, 260);
  });

  test('shortModelLabel, estimateContextWindow, childStates telemetry and botSummary rollup persist after bot.end', () => {
    assert.equal(shortModelLabel('gemini-4-hydrogen'), 'Hydrogen');
    assert.equal(shortModelLabel('claude-sonnet-5-5-high'), 'Sonnet 5.5');
    assert.equal(estimateContextWindow('gemini-4-hydrogen'), 1_000_000);
    assert.equal(estimateContextWindow('claude-sonnet-5-5'), 200_000);

    const parent = createState('p1');
    applyEvent(parent, normalizeEvent({ kind: 'bot.start', session: 'p1', id: 'b1', role: 'Skill Router Bot', type: 'team-skill-router', tier: 'flash', task: 'Route skills', ts: '2026-01-01T00:00:01Z' }));
    applyEvent(parent, normalizeEvent({ kind: 'bot.link', session: 'p1', id: 'b1', childSession: 'c1', ts: '2026-01-01T00:00:02Z' }));

    const child = createState('c1');
    applyEvent(child, normalizeEvent({ kind: 'usage', session: 'c1', model: 'gemini-4-hydrogen', input: 5000, cacheRead: 30000, output: 4000 }));
    applyEvent(child, normalizeEvent({ kind: 'plan.focus', session: 'c1', text: 'Scanning skills' }));
    applyEvent(child, normalizeEvent({ kind: 'plan.update', session: 'c1', items: [{ title: 'Ensure catalog', status: 'done' }, { title: 'Score', status: 'running' }] }));
    applyEvent(child, normalizeEvent({ kind: 'tool.start', session: 'c1', id: 'ct1', name: 'run_command', summary: 'skill-catalog.mjs ensure' }));

    const liveSnap = buildSnapshot(parent, { now: Date.parse('2026-01-01T00:00:10Z'), extras: { childStates: new Map([['c1', child]]) } });
    assert.equal(liveSnap.bots[0].shortModel, 'Hydrogen');
    assert.equal(liveSnap.bots[0].contextPercent, 3.9);
    assert.equal(liveSnap.bots[0].livePhase, 'tool');
    assert.equal(liveSnap.bots[0].steps.done, 1);
    assert.equal(liveSnap.bots[0].steps.percent, 50);
    assert.match(liveSnap.bots[0].activityLine, /run_command: skill-catalog\.mjs ensure/);
    assert.equal(liveSnap.botSummary.running, 1);
    assert.equal(liveSnap.botSummary.toolCount, 1);

    // Finish tool and bot; telemetry persists in summary & card
    applyEvent(child, normalizeEvent({ kind: 'tool.end', session: 'c1', id: 'ct1', ok: true, ms: 250 }));
    applyEvent(parent, normalizeEvent({ kind: 'bot.end', session: 'p1', id: 'b1', ok: true, ts: '2026-01-01T00:00:15Z' }));
    const doneSnap = buildSnapshot(parent, { now: Date.parse('2026-01-01T00:00:20Z'), extras: { childStates: new Map([['c1', child]]) } });
    assert.equal(doneSnap.bots[0].status, 'done');
    assert.equal(doneSnap.bots[0].livePhase, 'done');
    assert.equal(doneSnap.bots[0].contextPercent, 3.9);
    assert.equal(doneSnap.bots[0].recentTools[0].name, 'run_command');
    assert.equal(doneSnap.botSummary.done, 1);
    assert.equal(doneSnap.botSummary.running, 0);
    assert.equal(doneSnap.botSummary.totalTokens, 39000);
    assert.equal(doneSnap.tools.total, 1);
    assert.equal(doneSnap.tools.recent[0].bot, 'Skill Router Bot');
  });

  test('links board snapshots to progress, bots, and child tool attribution', () => {
    assert.equal(estimateContextWindow('gpt-6.3-astra'), 258_400);
    const snap = fold([
      {
        kind: 'board.snapshot',
        goal: 'Ship V6',
        tasks: [
          { id: 'T1', title: 'Dose audit', status: 'done', role: 'reviewer', tier: 'strong', owner: 'Carver' },
          { id: 'T2', title: 'QC tests', status: 'doing', role: 'worker', tier: 'standard', owner: 'Lovelace' },
          { id: 'T3', title: 'Docs', status: 'todo', role: 'worker', tier: 'lite', owner: '' },
        ],
      },
    ]);
    assert.equal(snap.progress.total, 3);
    assert.equal(snap.progress.done, 1);
    assert.equal(snap.progress.running, 1);
    assert.equal(snap.progress.percent, 33);
    assert.match(snap.progress.focus, /T2 QC tests/);
    assert.equal(snap.bots.length, 2);
    assert.equal(snap.bots[0].role, 'Lovelace');
    assert.equal(snap.bots[0].status, 'running');
    assert.equal(snap.bots[0].boardTaskId, 'T2');
    assert.equal(snap.bots[1].role, 'Carver');
    assert.equal(snap.bots[1].status, 'done');
    assert.equal(snap.board.summary.total, 3);
    assert.equal(snap.board.summary.done, 1);
    assert.equal(snap.board.summary.running, 1);
    assert.equal(snap.board.summary.todo, 1);
    assert.equal(snap.board.summary.percent, 33);
  });

  test('deduplicates task ID prefixes and fuses subtasks from board, bot-plan, bot-tools, and notes', () => {
    const parent = createState('p-board');
    applyEvent(parent, normalizeEvent({
      kind: 'board.snapshot',
      session: 'p-board',
      goal: 'Disk audit',
      tasks: [
        {
          id: 'T1',
          title: 'T1 Explicit subtasks',
          status: 'doing',
          role: 'worker',
          tier: 'standard',
          owner: 'alpha',
          subtasks: [
            { id: 'S1', title: 'Step A', status: 'done' },
            { id: 'S2', title: 'Step B', status: 'doing' },
          ],
        },
        { id: 'T2', title: 'T2: Bot plan card', status: 'doing', role: 'worker', tier: 'standard', owner: 'Lovelace' },
        { id: 'T3', title: 'T3 Tool trace card', status: 'doing', role: 'worker', tier: 'standard', owner: 'Carver' },
        { id: 'T4', title: 'T4 Notes fallback', status: 'todo', deps: ['T1', 'T2'], doneWhen: 'summary.md' },
      ],
    }));
    applyEvent(parent, normalizeEvent({ kind: 'bot.start', session: 'p-board', id: 'b-love', role: 'Lovelace', childSession: 'c-love' }));
    applyEvent(parent, normalizeEvent({ kind: 'bot.start', session: 'p-board', id: 'b-carv', role: 'Carver', childSession: 'c-carv' }));

    const childLove = createState('c-love');
    applyEvent(childLove, normalizeEvent({ kind: 'plan.update', session: 'c-love', items: [{ title: 'Inspect A', status: 'done' }, { title: 'Inspect B', status: 'running' }] }));

    const childCarv = createState('c-carv');
    applyEvent(childCarv, normalizeEvent({ kind: 'tool.start', session: 'c-carv', id: 't-1', name: 'read_file', summary: 'cache.json' }));
    applyEvent(childCarv, normalizeEvent({ kind: 'tool.end', session: 'c-carv', id: 't-1', ok: true, ms: 40 }));
    applyEvent(childCarv, normalizeEvent({ kind: 'tool.start', session: 'c-carv', id: 't-2', name: 'shell', summary: 'du -sh' }));

    const snap = buildSnapshot(parent, {
      now: Date.parse('2026-01-01T00:00:30Z'),
      extras: { childStates: new Map([['c-love', childLove], ['c-carv', childCarv]]) },
    });

    const t1 = snap.board.tasks.find((x) => x.id === 'T1');
    const t2 = snap.board.tasks.find((x) => x.id === 'T2');
    const t3 = snap.board.tasks.find((x) => x.id === 'T3');
    const t4 = snap.board.tasks.find((x) => x.id === 'T4');

    assert.equal(t1.displayTitle, 'Explicit subtasks');
    assert.equal(t1.subtaskSource, 'board');
    assert.equal(t1.progress.done, 1);
    assert.equal(t1.progress.total, 2);
    assert.equal(t1.progress.percent, 50);

    assert.equal(t2.displayTitle, 'Bot plan card');
    assert.equal(t2.subtaskSource, 'bot-plan');
    assert.equal(t2.subtasks[0].title, 'Inspect A');
    assert.equal(t2.subtasks[1].status, 'doing');

    assert.equal(t3.displayTitle, 'Tool trace card');
    assert.equal(t3.subtaskSource, 'bot-tools');
    assert.equal(t3.subtasks.at(-1).title, 'shell');
    assert.equal(t3.subtasks.at(-1).status, 'doing');

    assert.equal(t4.displayTitle, 'Notes fallback');
    assert.equal(t4.subtaskSource, 'notes');
    assert.match(t4.subtasks[0].title, /T1, T2/);
    assert.match(t4.subtasks[1].title, /summary\.md/);
  });

  test('classifies bot graph layers, derives parentBotIds from router/deps/reviewer, and flags waitingUser', () => {
    assert.equal(classifyBotLayer({ role: 'Skill Router Bot' }), 1);
    assert.equal(classifyBotLayer({ role: 'Worker-A', type: 'worker' }), 2);
    assert.equal(classifyBotLayer({ role: 'Deep Reviewer', type: 'team-reviewer-deep' }), 3);

    const state = createState('graph-s1');
    applyEvent(state, normalizeEvent({
      kind: 'board.snapshot',
      session: 'graph-s1',
      goal: 'Graph test',
      tasks: [
        { id: 'T1', title: 'Route', status: 'done', owner: 'Router' },
        { id: 'T2', title: 'Build A', status: 'doing', owner: 'WorkerA', deps: ['T1'] },
        { id: 'T3', title: 'Blocked task', status: 'blocked', owner: 'WorkerB' },
        { id: 'T4', title: 'Review', status: 'todo', owner: 'Reviewer', deps: ['T2'] },
      ],
    }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s1', id: 'b-r', role: 'Skill Router Bot', note: 'Router' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.end', session: 'graph-s1', id: 'b-r', status: 'done' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s1', id: 'b-a', role: 'WorkerA', task: 'T2 build' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s1', id: 'b-b', role: 'WorkerB', task: 'T3 blocked', external: true }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s1', id: 'b-rv', role: 'Reviewer', task: 'T4 review' }));

    const snap = buildSnapshot(state, { now: Date.parse('2026-01-01T00:01:00Z') });
    const byId = Object.fromEntries(snap.bots.map((b) => [b.id, b]));
    assert.equal(byId['b-r'].graphLayer, 1);
    assert.deepEqual(byId['b-r'].parentBotIds, ['__director__']);
    assert.equal(byId['b-a'].graphLayer, 2);
    assert.deepEqual(byId['b-a'].parentBotIds, ['b-r']);
    assert.equal(byId['b-b'].waitingUser, true);
    assert.deepEqual(byId['b-b'].parentBotIds, ['__director__']);
    assert.equal(byId['b-rv'].graphLayer, 3);
    assert.deepEqual(byId['b-rv'].parentBotIds, ['b-a']);
  });

  test('gates waitingUser strictly, preserves parentBotId hierarchy, and breaks parent cycles', () => {
    const state = createState('graph-s2');
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s2', id: 'parent-w', role: 'Worker-Parent' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s2', id: 'child-w', parentBotId: 'parent-w', role: 'Worker-Child' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s2', id: 'done-neg', role: 'Worker-Done' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.end', session: 'graph-s2', id: 'done-neg', ok: true, note: 'no waiting needed' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s2', id: 'fail-neg', role: 'Worker-Fail' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.end', session: 'graph-s2', id: 'fail-neg', ok: false, note: 'confirmed crash' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s2', id: 'wait-pos', role: 'Worker-Wait' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s2', id: 'cyc-a', parentBotId: 'cyc-b', role: 'Worker-CycA' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'graph-s2', id: 'cyc-b', parentBotId: 'cyc-a', role: 'Worker-CycB' }));
    applyEvent(state, normalizeEvent({
      kind: 'board.snapshot',
      session: 'graph-s2',
      goal: 'Waiting check',
      tasks: [{ id: 'T9', title: 'Wait user', status: 'blocked', owner: 'Worker-Wait' }],
    }));

    const snap = buildSnapshot(state, { now: Date.parse('2026-01-01T00:02:00Z') });
    const byId = Object.fromEntries(snap.bots.map((b) => [b.id, b]));
    assert.deepEqual(byId['child-w'].parentBotIds, ['parent-w']);
    assert.equal(byId['done-neg'].waitingUser, false);
    assert.equal(byId['fail-neg'].waitingUser, false);
    assert.equal(byId['wait-pos'].waitingUser, true);
    assert.deepEqual(byId['cyc-a'].parentBotIds, ['__director__']);
    assert.deepEqual(byId['cyc-b'].parentBotIds, ['__director__']);
  });

  test('builds real-data snap.tokens with watermark, 20-call cap, cacheDropCount, fleet aggregation, and quota', () => {
    const state = createState('tok-s1');
    applyEvent(state, normalizeEvent({ kind: 'session.start', session: 'tok-s1', model: 'claude-sonnet-4', contextWindow: 100_000 }));
    for (let i = 0; i < 25; i++) {
      const cr = i === 24 ? 100 : 900; // call 24 is a cache drop (10%)
      const inp = i === 24 ? 900 : 100; // normal calls are 90%
      applyEvent(state, normalizeEvent({
        kind: 'usage',
        session: 'tok-s1',
        model: 'claude-sonnet-4',
        input: inp,
        cacheRead: cr,
        output: 200,
      }));
    }
    applyEvent(state, normalizeEvent({ kind: 'context.event', session: 'tok-s1', action: 'compact', source: 'checkpoint' }));
    applyEvent(state, normalizeEvent({
      kind: 'quota.update',
      session: 'tok-s1',
      provider: 'codex',
      windows: [{ id: 'primary', label: '5h', usedPct: 20, remainingPct: 80, windowMinutes: 300 }],
    }));
    // Force high watermark (>88%)
    applyEvent(state, normalizeEvent({ kind: 'usage', session: 'tok-s1', model: 'claude-sonnet-4', input: 85_000, cacheRead: 5_000, output: 1_000 }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'tok-s1', id: 'b-sub', role: 'Helper', childSession: 'sub-1' }));

    const child = createState('sub-1');
    applyEvent(child, normalizeEvent({ kind: 'usage', session: 'sub-1', model: 'claude-haiku-3.5', input: 10_000, cacheRead: 0, output: 1_000 }));

    const snap = buildSnapshot(state, { extras: { childStates: new Map([['sub-1', child]]) } });
    assert.equal(snap.tokens.context.level, 'crit');
    assert.equal(snap.tokens.context.compactions, 1);
    assert.equal(snap.tokens.recent.length, 20);
    assert.equal(snap.tokens.cacheDropCount, 2); // call 24 (10%) + high-watermark call (6%)
    assert.equal(snap.tokens.fleet.length, 2);
    assert.equal(snap.tokens.breakdown.subTokens, 11_000);
    assert.equal(snap.tokens.quota.provider, 'codex');
    assert.equal(snap.tokens.quota.windows[0].remainingPct, 80);
  });

  test('populates v2.4.0 context lastInput/sources, multi-model execMode list, and fleet mode badges', () => {
    const state = createState('tok-v24');
    applyEvent(state, normalizeEvent({ kind: 'session.start', session: 'tok-v24', model: 'gemini-4-hydrogen-high' }));
    applyEvent(state, normalizeEvent({ kind: 'usage', session: 'tok-v24', model: 'gemini-4-hydrogen-high', input: 1000, cacheRead: 9000, output: 500, execMode: 'plan' }));
    applyEvent(state, normalizeEvent({ kind: 'usage', session: 'tok-v24', model: 'gemini-helium-high', input: 2000, cacheRead: 8000, output: 400, execMode: 'exec' }));
    applyEvent(state, normalizeEvent({ kind: 'skill.assign', session: 'tok-v24', skill: 'orchestra-kit' }));
    applyEvent(state, normalizeEvent({ kind: 'memory.activity', session: 'tok-v24', action: 'read', target: 'MEMORY.md' }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'tok-v24', id: 'b-rv', role: 'Deep Reviewer', type: 'team-reviewer-deep', childSession: 'c-rv' }));
    const child = createState('c-rv');
    applyEvent(child, normalizeEvent({ kind: 'usage', session: 'c-rv', model: 'claude-haiku-3.5', input: 1000, cacheRead: 3000, output: 200 }));

    const snap = buildSnapshot(state, { extras: { childStates: new Map([['c-rv', child]]) } });
    assert.equal(snap.tokens.context.lastInput, 2000);
    assert.equal(snap.tokens.context.lastCacheRead, 8000);
    assert.equal(snap.tokens.context.lastOutput, 400);
    assert.equal(snap.tokens.context.sources.skills, 1);
    assert.equal(snap.tokens.context.sources.memRead, 1);
    assert.equal(snap.tokens.context.sources.bots, 1);

    assert.equal(snap.tokens.models.length, 3);
    const byShort = Object.fromEntries(snap.tokens.models.map((m) => [m.shortModel, m]));
    assert.equal(byShort.Hydrogen.mode, 'plan');
    assert.equal(byShort.Helium.mode, 'exec');
    assert.equal(byShort.Helium.isCurrent, true);
    assert.ok(byShort.Helium.savedVsMainPct > 50);
    assert.equal(byShort['Haiku 3.5'].mode, 'review');
    assert.equal(snap.tokens.fleet.find((f) => f.id === 'b-rv').mode, 'review');
  });

  test('tracks turnSeq/runSeq, separates currentRun from history, and prevents false idle when bots run', () => {
    const state = createState('run-scope-s1');
    const t0 = Date.parse('2026-12-29T01:00:00Z');
    applyEvent(state, normalizeEvent({ kind: 'session.summary', session: 'run-scope-s1', lastAsk: 'Turn 1', ts: new Date(t0).toISOString() }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'run-scope-s1', id: 'old-1', role: 'OldWorker', ts: new Date(t0 + 1000).toISOString() }));
    applyEvent(state, normalizeEvent({ kind: 'bot.end', session: 'run-scope-s1', id: 'old-1', ok: true, ts: new Date(t0 + 2000).toISOString() }));

    applyEvent(state, normalizeEvent({ kind: 'session.summary', session: 'run-scope-s1', lastAsk: 'Turn 2', ts: new Date(t0 + 5000).toISOString() }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'run-scope-s1', id: 'cur-1', role: 'CurWorker1', childSession: 'c-1', ts: new Date(t0 + 6000).toISOString() }));
    applyEvent(state, normalizeEvent({ kind: 'bot.start', session: 'run-scope-s1', id: 'cur-2', role: 'CurWorker2', ts: new Date(t0 + 6100).toISOString() }));
    applyEvent(state, normalizeEvent({ kind: 'session.phase', session: 'run-scope-s1', phase: 'idle', ts: new Date(t0 + 7000).toISOString() }));

    const child = createState('c-1');
    applyEvent(child, normalizeEvent({ kind: 'session.phase', session: 'c-1', phase: 'running', ts: new Date(t0 + 180_000).toISOString() }));

    const snap = buildSnapshot(state, { now: t0 + 185_000, extras: { childStates: new Map([['c-1', child]]) } });
    // Even though parent emitted idle at t0+7s, child was active at t0+180s and 2 bots are running -> phase stays 'running'!
    assert.equal(snap.session.phase, 'running');
    assert.equal(snap.botSummary.total, 3);
    assert.equal(snap.botSummary.running, 2);
    assert.equal(snap.botSummary.currentRun.seq, 2);
    assert.equal(snap.botSummary.currentRun.total, 2);
    assert.equal(snap.botSummary.currentRun.running, 2);
    const byId = Object.fromEntries(snap.bots.map((b) => [b.id, b]));
    assert.equal(byId['old-1'].isCurrentRun, false);
    assert.equal(byId['old-1'].runSeq, 1);
    assert.equal(byId['cur-1'].isCurrentRun, true);
    assert.equal(byId['cur-1'].runSeq, 2);
  });

  test('v2.5.0 QA regressions: Claude date label, unnamed usage retention, per-model ctxWindow, board runSeq, waiting split', () => {
    assert.equal(shortModelLabel('claude-sonnet-4-20250514'), 'Sonnet 4');
    assert.equal(shortModelLabel('claude-sonnet-5-5-high'), 'Sonnet 5.5');

    // Unnamed ev.model === '' usage must not be dropped when a named model exists
    const st = createState('model-edge');
    const t0 = Date.parse('2026-12-29T02:00:00Z');
    applyEvent(st, normalizeEvent({ kind: 'session.start', session: 'model-edge', model: 'gpt-5.4', contextWindow: 272_000, ts: new Date(t0).toISOString() }));
    applyEvent(st, normalizeEvent({ kind: 'usage', session: 'model-edge', model: 'gpt-5.4', input: 1000, cacheRead: 0, output: 100, ts: new Date(t0 + 100).toISOString() }));
    // Clear model context, switch to o3 without explicit window -> must NOT bleed 272k
    applyEvent(st, normalizeEvent({ kind: 'session.start', session: 'model-edge', model: 'o3', ts: new Date(t0 + 200).toISOString() }));
    applyEvent(st, normalizeEvent({ kind: 'usage', session: 'model-edge', model: '', input: 500, cacheRead: 0, output: 50, ts: new Date(t0 + 300).toISOString() }));
    const snapEdge = buildSnapshot(st, { now: t0 + 1000 });
    assert.equal(snapEdge.tokens.context.max, 200_000);
    const modelsTotal = snapEdge.tokens.models.reduce((n, m) => n + m.tokens, 0);
    assert.equal(modelsTotal, snapEdge.tokens.breakdown.total);
    assert.equal(modelsTotal, 1650);

    // Pure unnamed usage with no session.model still accounted under 'unknown'
    const stAnon = createState('anon-usage');
    applyEvent(stAnon, normalizeEvent({ kind: 'usage', session: 'anon-usage', model: '', input: 200, cacheRead: 0, output: 50, ts: new Date(t0).toISOString() }));
    const snapAnon = buildSnapshot(stAnon, { now: t0 + 500 });
    assert.equal(snapAnon.tokens.models.reduce((n, m) => n + m.tokens, 0), 250);

    // Synthetic board-* bots inherit turnSeq so completed board tasks stay in currentRun
    const stBoard = createState('board-turn');
    applyEvent(stBoard, normalizeEvent({ kind: 'session.summary', session: 'board-turn', lastAsk: 'Turn 1', ts: new Date(t0).toISOString() }));
    applyEvent(stBoard, normalizeEvent({ kind: 'session.summary', session: 'board-turn', lastAsk: 'Turn 2', ts: new Date(t0 + 100).toISOString() }));
    applyEvent(stBoard, normalizeEvent({
      kind: 'board.snapshot',
      session: 'board-turn',
      tasks: [{ id: 'T1', title: 'Audit', owner: 'Reviewer', role: 'reviewer', status: 'done' }],
      ts: new Date(t0 + 200).toISOString(),
    }));
    const snapBoard = buildSnapshot(stBoard, { now: t0 + 1000 });
    assert.equal(snapBoard.bots.length, 1);
    assert.equal(snapBoard.bots[0].id, 'board-T1');
    assert.equal(snapBoard.bots[0].isCurrentRun, true);

    // botSummary.running excludes waitingUser while botSummary.waiting counts it
    const stWait = createState('wait-split');
    applyEvent(stWait, normalizeEvent({ kind: 'bot.start', session: 'wait-split', id: 'b-run', role: 'W1', ts: new Date(t0).toISOString() }));
    applyEvent(stWait, normalizeEvent({ kind: 'bot.start', session: 'wait-split', id: 'b-wait', role: 'W2', ts: new Date(t0 + 50).toISOString() }));
    applyEvent(stWait, normalizeEvent({
      kind: 'board.snapshot',
      session: 'wait-split',
      tasks: [{ id: 'TW', title: 'Confirm', owner: 'W2', role: 'worker', status: 'blocked' }],
      ts: new Date(t0 + 100).toISOString(),
    }));
    const snapWait = buildSnapshot(stWait, { now: t0 + 500 });
    assert.equal(snapWait.botSummary.running, 1);
    assert.equal(snapWait.botSummary.waiting, 1);
    assert.equal(snapWait.session.phase, 'running');

    // Empty initial model -> task_started(272k) -> named model (gpt-5.4) must preserve 272k window
    const stInherit = createState('inherit-ctx');
    applyEvent(stInherit, normalizeEvent({ kind: 'session.start', session: 'inherit-ctx', model: '', ts: new Date(t0).toISOString() }));
    applyEvent(stInherit, normalizeEvent({ kind: 'session.start', session: 'inherit-ctx', contextWindow: 272_000, ts: new Date(t0 + 100).toISOString() }));
    applyEvent(stInherit, normalizeEvent({ kind: 'session.start', session: 'inherit-ctx', model: 'gpt-5.4', ts: new Date(t0 + 200).toISOString() }));
    const snapInherit = buildSnapshot(stInherit, { now: t0 + 500 });
    assert.equal(snapInherit.tokens.context.max, 272_000);
    assert.equal(stInherit.session.contextWindows['gpt-5.4'], 272_000);
  });
});
