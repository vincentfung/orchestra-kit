import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { clip, normalizeEvent, redact, summarizeToolCall, unwrapArg } from '../lib/dispatch-hub/schema.mjs';

describe('schema helpers', () => {
  test('redact removes common secret shapes', () => {
    const joined = [
      `key ${'sk-'}${'a'.repeat(24)}`,
      `Authorization: Bearer ${'x'.repeat(20)}`,
      'password=hunter2',
      `${'gh'}${'p_'}${'A'.repeat(30)}`,
    ].join(' | ');
    const out = redact(joined);
    assert.ok(!/hunter2|sk-a|ghp_A|Bearer x/.test(out), out);
    assert.ok(out.includes('[redacted]'));
  });

  test('clip flattens whitespace and truncates with an ellipsis', () => {
    assert.equal(clip('a\n  b\tc', 50), 'a b c');
    const long = clip('x'.repeat(300), 20);
    assert.equal(long.length, 20);
    assert.ok(long.endsWith('\u2026'));
  });

  test('unwrapArg decodes JSON-encoded transcript arguments', () => {
    assert.equal(unwrapArg('"C:\\\\a\\\\b.txt"'), 'C:\\a\\b.txt');
    assert.deepEqual(unwrapArg('[{"a":1}]'), [{ a: 1 }]);
    assert.equal(unwrapArg('plain text'), 'plain text');
    assert.equal(unwrapArg('[not json'), '[not json');
    assert.equal(unwrapArg(7), 7);
  });

  test('summarizeToolCall gives short redacted summaries', () => {
    assert.equal(summarizeToolCall('read_file', { Path: JSON.stringify('C:\\proj\\src\\index.mjs') }), 'src/index.mjs');
    assert.equal(summarizeToolCall('run_command', { CommandLine: JSON.stringify('npm test --token=abc123') }).includes('abc123'), false);
    assert.equal(summarizeToolCall('update_steps', { steps: '[]' }), '');
    assert.equal(summarizeToolCall('search_web', { query: JSON.stringify('node sse') }), 'node sse');
  });
});

describe('normalizeEvent', () => {
  test('rejects unknown kinds and malformed input', () => {
    assert.equal(normalizeEvent(null), null);
    assert.equal(normalizeEvent({ kind: 'drop.table' }), null);
    assert.equal(normalizeEvent({ kind: 'tool.start', name: 'x' }), null);
    assert.equal(normalizeEvent({ kind: 'tool.end' }), null);
  });

  test('sanitizes session ids, statuses and text', () => {
    const ev = normalizeEvent({ kind: 'plan.update', session: '../evil', items: [{ title: ' Step  one ', status: 'IN-PROGRESS' }, { title: '' }] });
    assert.equal(ev.session, 'default');
    assert.equal(normalizeEvent({ kind: 'note', session: '..', text: 'dotdot' }).session, 'default');
    assert.equal(normalizeEvent({ kind: 'note', session: '.', text: 'dot' }).session, 'default');
    assert.equal(normalizeEvent({ kind: 'bot.start', id: 'b1', childSession: '..' }).childSession, '');
    assert.deepEqual(ev.items, [{ title: 'Step one', status: 'pending' }]);
    const ok = normalizeEvent({ kind: 'plan.update', session: 'abc-1', items: [{ title: 'A', status: 'done' }] });
    assert.equal(ok.session, 'abc-1');
    assert.equal(ok.items[0].status, 'done');
  });

  test('redacts secrets inside event text', () => {
    const ev = normalizeEvent({ kind: 'note', text: `token=${'z'.repeat(30)} remains` });
    assert.ok(!ev.text.includes('zzzz'));
  });

  test('normalizes extended board.snapshot fields and redacts secrets inside subtasks and notes', () => {
    const secret = `sk-${'s'.repeat(24)}`;
    const ev = normalizeEvent({
      kind: 'board.snapshot',
      goal: 'Disk audit',
      tasks: [{
        id: 'T1',
        title: 'T1 Scan',
        status: 'doing',
        role: 'worker',
        tier: 'standard',
        owner: 'software',
        deps: ['T0', '../bad'],
        notes: [`found ${secret}`],
        doneWhen: 'report ready',
        subtasks: [
          { id: 'S1', title: 'Read dir', status: 'done' },
          { id: 'S2', title: `Check ${secret}`, status: 'UNKNOWN' },
          { id: 'S3', title: '', status: 'todo' },
        ],
      }],
    });
    assert.equal(ev.tasks.length, 1);
    assert.deepEqual(ev.tasks[0].deps, ['T0']);
    assert.ok(!ev.tasks[0].notes[0].includes('ssss'));
    assert.equal(ev.tasks[0].doneWhen, 'report ready');
    assert.equal(ev.tasks[0].subtasks.length, 2);
    assert.equal(ev.tasks[0].subtasks[0].status, 'done');
    assert.equal(ev.tasks[0].subtasks[1].status, 'todo');
    assert.ok(!ev.tasks[0].subtasks[1].title.includes('ssss'));
  });

  test('preserves valid parentBotId and rejects invalid chars on bot.start and bot.link', () => {
    const badStartEv = normalizeEvent({
      kind: 'bot.start',
      session: 's1',
      id: 'child-1',
      parentBotId: 'parent_01 bad/chars',
      role: 'Worker',
    });
    assert.equal(badStartEv.parentBotId, '');

    const okStartEv = normalizeEvent({
      kind: 'bot.start',
      session: 's1',
      id: 'child-1',
      parentBotId: 'parent_01.ok-id',
      role: 'Worker',
    });
    assert.equal(okStartEv.parentBotId, 'parent_01.ok-id');

    const linkEv = normalizeEvent({
      kind: 'bot.link',
      session: 's1',
      id: 'child-2',
      childSession: 'sub-2',
      parentBotId: 'parent-02',
    });
    assert.equal(linkEv.parentBotId, 'parent-02');
  });

  test('normalizes context.event, quota.update, and optional usage.durationMs', () => {
    const usage = normalizeEvent({ kind: 'usage', model: 'gpt-5', input: 100, cacheRead: 400, output: 50, durationMs: 1234.6 });
    assert.equal(usage.durationMs, 1235);
    assert.equal(usage.execMode, '');
    assert.equal(normalizeEvent({ kind: 'usage', input: 1, execMode: 'PLAN' }).execMode, 'plan');
    assert.equal(normalizeEvent({ kind: 'usage', input: 1, execMode: 'exec' }).execMode, 'exec');
    assert.equal(normalizeEvent({ kind: 'usage', input: 1, execMode: 'review' }).execMode, 'review');
    assert.equal(normalizeEvent({ kind: 'usage', input: 1, execMode: 'bogus' }).execMode, '');

    assert.equal(normalizeEvent({ kind: 'context.event', action: 'bogus' }), null);
    const ce = normalizeEvent({ kind: 'context.event', action: 'compact', source: 'checkpoint' });
    assert.equal(ce.action, 'compact');
    assert.equal(ce.source, 'checkpoint');

    assert.equal(normalizeEvent({ kind: 'quota.update', windows: [] }), null);
    const qu = normalizeEvent({
      kind: 'quota.update',
      provider: 'codex',
      windows: [{ id: 'primary', label: '5h', usedPct: 35, windowMinutes: 300, resetsAt: 1798500000 }],
    });
    assert.equal(qu.provider, 'codex');
    assert.equal(qu.windows.length, 1);
    assert.equal(qu.windows[0].usedPct, 35);
    assert.equal(qu.windows[0].remainingPct, 65);
    assert.ok(qu.windows[0].resetsAt.endsWith('Z'));

    const absurd = normalizeEvent({
      kind: 'quota.update',
      provider: 'codex',
      windows: [{ id: 'primary', label: '5h', usedPct: 10, resetsAt: 1e20 }],
    });
    assert.equal(absurd.windows[0].resetsAt, null);
  });
});
