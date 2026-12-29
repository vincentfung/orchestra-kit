import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { listTranscripts, StepTranslator, transcriptPath } from '../lib/dispatch-hub/antigravity.mjs';
import { applyEvent, buildSnapshot, createState } from '../lib/dispatch-hub/reducer.mjs';
import { normalizeEvent } from '../lib/dispatch-hub/schema.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

const SUB_CONV = '11111111-2222-3333-4444-555555555555';
const enc = (v) => JSON.stringify(v);

export function sampleSteps() {
  return [
    { step_index: 0, type: 'USER_INPUT', created_at: '2026-01-01T00:00:00Z', content: '<USER_REQUEST>\nBuild the thing\n</USER_REQUEST>\n<ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>' },
    {
      step_index: 1, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:01Z', model: 'model-a', input_tokens: 100, cache_read_tokens: 400, output_tokens: 20,
      tool_calls: [
        { name: 'update_steps', args: { steps: enc([{ title: 'Plan', status: 'done' }, { title: 'Build', status: 'in_progress' }, { title: 'Ship', status: 'pending' }]) } },
        { name: 'update_focus', args: { focus: enc('Building') } },
        { name: 'read_file', args: { Path: enc('C:\\x\\skills\\skill-dispatcher\\SKILL.md') } },
        { name: 'invoke_subagent', args: { Role: enc('Code Reviewer'), TypeName: enc('team-reviewer'), Model: enc('flash'), Prompt: enc('Review it') } },
        { name: 'run_command', args: { CommandLine: enc('npm test'), toolSummary: enc('Run tests') } },
      ],
    },
    { step_index: 2, type: 'GENERIC', created_at: '2026-01-01T00:00:02Z', content: 'OK' },
    { step_index: 3, type: 'GENERIC', created_at: '2026-01-01T00:00:02Z', content: 'OK' },
    { step_index: 4, type: 'GENERIC', created_at: '2026-01-01T00:00:02Z', content: 'file text' },
    { step_index: 5, type: 'GENERIC', created_at: '2026-01-01T00:00:03Z', content: `Started subagent {"conversationId":"${SUB_CONV}"}` },
    { step_index: 6, type: 'GENERIC', created_at: '2026-01-01T00:00:09Z', content: 'Command exited with code 1\nFAIL' },
    { step_index: 7, type: 'USER_INPUT', source: 'SYSTEM', created_at: '2026-01-01T00:00:20Z', content: `[Message] sender=${SUB_CONV} priority=HIGH content=done` },
    { step_index: 8, type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:21Z', model: 'model-a', input_tokens: 10, output_tokens: 5, tool_calls: [] },
  ];
}

function foldSteps(steps) {
  const tr = new StepTranslator({ sessionId: 'conv-1' });
  const state = createState('conv-1');
  for (const step of steps) {
    for (const raw of tr.translate(step)) {
      const ev = normalizeEvent(raw);
      assert.ok(ev, `event rejected: ${JSON.stringify(raw)}`);
      applyEvent(state, ev);
    }
  }
  return buildSnapshot(state, { now: Date.parse('2026-01-01T00:00:30Z') });
}

describe('antigravity transcript adapter', () => {
  test('derives plan, focus, bots, tools, skills and usage from steps', () => {
    const snap = foldSteps(sampleSteps());
    assert.equal(snap.session.title, 'Build the thing');
    assert.equal(snap.session.phase, 'idle');
    assert.deepEqual(snap.progress.items.map((i) => i.status), ['done', 'running', 'pending']);
    assert.equal(snap.progress.focus, 'Building');
    assert.equal(snap.skills.used[0].skill, 'skill-dispatcher');
    assert.equal(snap.usage.requests, 2);
    assert.equal(snap.usage.cacheRead, 400);

    assert.equal(snap.tools.total, 5);
    assert.equal(snap.tools.errors, 1);
    const run = snap.tools.recent.find((t) => t.name === 'run_command');
    assert.equal(run.ok, false);
    assert.equal(run.summary, 'Run tests');
    assert.ok(!snap.tools.recent.some((t) => t.name === 'update_steps'), 'quiet tools stay out of the recent list');

    assert.equal(snap.bots.length, 1);
    assert.equal(snap.bots[0].role, 'Code Reviewer');
    assert.equal(snap.bots[0].tier, 'flash');
    assert.equal(snap.bots[0].status, 'done');
    assert.equal(snap.bots[0].childSession, SUB_CONV);
  });

  test('a subagent stays running until its completion marker arrives', () => {
    const steps = sampleSteps().filter((s) => s.step_index <= 6);
    const snap = foldSteps(steps);
    assert.equal(snap.bots[0].status, 'running');
    assert.equal(snap.session.phase, 'running');
  });

  test('unknown or malformed steps are ignored', () => {
    const tr = new StepTranslator({ sessionId: 'c' });
    assert.deepEqual(tr.translate(null), []);
    assert.deepEqual(tr.translate({ type: 'SOMETHING_ELSE' }), []);
    assert.deepEqual(tr.translate({ type: 'GENERIC', content: 'orphan result' }), []);
  });

  test('listTranscripts orders conversations by recent activity', () => {
    const app = makeTempDir();
    try {
      for (const [id, age] of [['old-conv', 3000], ['new-conv', 0]]) {
        const file = transcriptPath(app, id);
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, '{}\n');
        const t = new Date(Date.now() - age);
        fs.utimesSync(file, t, t);
      }
      fs.mkdirSync(path.join(app, 'brain', 'no-transcript'), { recursive: true });
      assert.deepEqual(listTranscripts(app).map((x) => x.id), ['new-conv', 'old-conv']);
      assert.deepEqual(listTranscripts(path.join(app, 'missing')), []);
    } finally {
      removeDir(app);
    }
  });

  test('captures memory injection, memory file reads, team-memory CLI commands, and session summary', () => {
    const tr = new StepTranslator({ sessionId: 'sess-mem-1' });
    const events = [
      { type: 'SYSTEM_MESSAGE', created_at: '2026-01-01T00:00:00Z', content: '[team-memory] Shared memory index: MEMORY.md' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: '2026-01-01T00:00:01Z', content: '<USER_REQUEST>\nCheck memory design\n</USER_REQUEST>' },
      {
        type: 'PLANNER_RESPONSE', created_at: '2026-01-01T00:00:02Z', content: 'Reviewing memory format and plan.',
        tool_calls: [
          { name: 'read_file', args: { Path: JSON.stringify('/home/user/.agents/memory/user/user_pref.md') } },
          { name: 'run_command', args: { CommandLine: JSON.stringify('node team-memory.mjs slice --task design') } },
        ],
      },
    ].flatMap((s) => tr.translate(s));

    assert.ok(events.some((e) => e.kind === 'memory.activity' && e.action === 'inject'));
    assert.ok(events.some((e) => e.kind === 'memory.activity' && e.action === 'read' && e.target === 'user/user_pref.md'));
    assert.ok(events.some((e) => e.kind === 'memory.activity' && e.action === 'cmd' && e.target === 'slice'));
    assert.ok(events.some((e) => e.kind === 'session.summary' && e.lastAsk === 'Check memory design'));
    assert.ok(events.some((e) => e.kind === 'session.summary' && e.lastOutcome === 'Reviewing memory format and plan.'));
  });

  test('emits context.event compact on CHECKPOINT step', () => {
    const tr = new StepTranslator({ sessionId: 'ckpt-s1' });
    const ev = tr.translate({ step_index: 5, type: 'CHECKPOINT', created_at: '2026-12-28T10:00:00Z' });
    assert.ok(ev.some((e) => e.kind === 'context.event' && e.action === 'compact' && e.source === 'checkpoint'));
  });

  test('tags usage execMode across exit_plan_mode and enter_plan_mode transitions', () => {
    const tr = new StepTranslator({ sessionId: 'plan-s1' });
    const e1 = tr.translate({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 1000,
      cache_read_tokens: 2000,
      output_tokens: 200,
      tool_calls: [{ name: 'exit_plan_mode', args: { plan: 'p' } }],
    });
    assert.equal(e1.find((e) => e.kind === 'usage').execMode, 'plan');

    const e2 = tr.translate({
      step_index: 2,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-high',
      input_tokens: 500,
      cache_read_tokens: 1500,
      output_tokens: 100,
      tool_calls: [{ name: 'edit_file', args: {} }],
    });
    assert.equal(e2.find((e) => e.kind === 'usage').execMode, 'exec');

    const e3 = tr.translate({
      step_index: 3,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-high',
      input_tokens: 400,
      cache_read_tokens: 1000,
      output_tokens: 80,
      tool_calls: [{ name: 'enter_plan_mode', args: { reason: 'check' } }],
    });
    assert.equal(e3.find((e) => e.kind === 'usage').execMode, 'exec');

    const e4 = tr.translate({
      step_index: 4,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-4-neon-high',
      input_tokens: 600,
      cache_read_tokens: 2400,
      output_tokens: 120,
      tool_calls: [],
    });
    assert.equal(e4.find((e) => e.kind === 'usage').execMode, 'plan');

    // Switch back to exec, then send a non-explicit USER_INPUT (e.g. SYSTEM_MESSAGE) — must stay exec
    tr.translate({ step_index: 5, type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'exit_plan_mode', args: {} }] });
    tr.translate({ step_index: 6, type: 'USER_INPUT', source: 'SYSTEM', content: 'subagent done' });
    const e7 = tr.translate({
      step_index: 7,
      type: 'PLANNER_RESPONSE',
      model: 'gemini-helium-high',
      input_tokens: 300,
      cache_read_tokens: 900,
      output_tokens: 60,
      tool_calls: [],
    });
    assert.equal(e7.find((e) => e.kind === 'usage').execMode, 'exec');
  });
});
