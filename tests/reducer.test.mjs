import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { applyEvent, buildSnapshot, createState } from '../lib/dispatch-hub/reducer.mjs';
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
});
