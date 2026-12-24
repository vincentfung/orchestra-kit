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
});
