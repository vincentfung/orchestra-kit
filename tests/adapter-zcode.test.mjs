import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  listZcodeTranscripts,
  zcodeRolloutDir,
  ZcodeStepTranslator,
  zcodeTranscriptPath,
} from '../lib/adapters/transcripts/zcode.mjs';
import { applyEvent, buildSnapshot, createState } from '../lib/dispatch-hub/reducer.mjs';
import { normalizeEvent } from '../lib/dispatch-hub/schema.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

function foldRecords(records, sessionId = 'sess_test-1') {
  const tr = new ZcodeStepTranslator({ sessionId });
  const state = createState(sessionId);
  for (const rec of records) {
    for (const raw of tr.translate(rec)) {
      const ev = normalizeEvent(raw);
      assert.ok(ev, `event rejected by normalizeEvent: ${JSON.stringify(raw)}`);
      applyEvent(state, ev);
    }
  }
  return {
    state,
    snap: buildSnapshot(state, {
      now: Date.parse('2026-12-17T10:01:30Z'),
      extras: { memory: { total: 1 } },
    }),
  };
}

describe('zcode rollout adapter', () => {
  test('zcodeRolloutDir and zcodeTranscriptPath resolve expected locations', () => {
    assert.equal(
      zcodeRolloutDir({ ZCODE_ROLLOUT_DIR: '/tmp/custom-rollout' }),
      path.resolve('/tmp/custom-rollout'),
    );
    assert.equal(
      zcodeRolloutDir({ ZCODE_HOME: '/tmp/zhome' }),
      path.join('/tmp/zhome', 'cli', 'rollout'),
    );
    assert.equal(
      zcodeRolloutDir({ HOME: '/tmp/home-u' }),
      path.join('/tmp/home-u', '.zcode', 'cli', 'rollout'),
    );
    assert.equal(
      zcodeTranscriptPath('/tmp/rollout', 'sess_abc-123'),
      path.join('/tmp/rollout', 'model-io-sess_abc-123.jsonl'),
    );
  });

  test('listZcodeTranscripts orders sess_* files newest first and ignores no-session unless nothing else', () => {
    const dir = makeTempDir('zcode-rollout-');
    try {
      const now = Date.now();
      const writeRollout = (name, ageMs) => {
        const file = path.join(dir, name);
        fs.writeFileSync(file, '{}\n');
        const t = new Date(now - ageMs);
        fs.utimesSync(file, t, t);
        return file;
      };

      writeRollout('model-io-sess_old-1.jsonl', 5000);
      writeRollout('model-io-sess_new-2.jsonl', 500);
      writeRollout('model-io-no-session.jsonl', 0);
      writeRollout('other-file.jsonl', 0);

      const list = listZcodeTranscripts(dir);
      assert.deepEqual(
        list.map((x) => x.id),
        ['sess_new-2', 'sess_old-1'],
      );
      assert.equal(listZcodeTranscripts(dir, { limit: 1 }).length, 1);

      const onlyNoSessDir = makeTempDir('zcode-nosess-');
      try {
        const nsFile = path.join(onlyNoSessDir, 'model-io-no-session.jsonl');
        fs.writeFileSync(nsFile, '{}\n');
        assert.deepEqual(
          listZcodeTranscripts(onlyNoSessDir).map((x) => x.id),
          ['no-session'],
        );
      } finally {
        removeDir(onlyNoSessDir);
      }

      assert.deepEqual(listZcodeTranscripts(path.join(dir, 'missing')), []);
    } finally {
      removeDir(dir);
    }
  });

  test('translates multi-turn tool-calls -> stop sequence into valid reducer snapshot', () => {
    const sessionId = 'sess_11111111-2222-3333-4444-555555555555';
    const records = [
      {
        type: 'model_io',
        sessionId,
        turnId: 'turn-1',
        requestId: 'req-1',
        attempt: 1,
        startedAt: '2026-12-17T10:00:00.000Z',
        completedAt: '2026-12-17T10:00:02.000Z',
        durationMs: 2000,
        model: { modelId: 'glm-4.7', providerId: 'zhipu' },
        request: {
          messages: [{ role: 'user', content: 'Review the skill and check user preferences' }],
          toolNames: ['read_file', 'run_command'],
        },
        response: {
          finishReason: 'tool-calls',
          modelId: 'glm-4.7-pro',
          text: '',
          toolCalls: [
            {
              id: 'call_skill_1',
              name: 'read_file',
              input: { Path: '/home/user/.agents/skills/skill-dispatcher/SKILL.md' },
            },
            {
              id: 'call_mem_2',
              name: 'read_file',
              input: { path: 'C:\\Users\\user\\.agents\\memory\\user\\user_prefs.md' },
            },
            {
              id: 'call_cmd_3',
              name: 'run_command',
              input: { CommandLine: 'node team-memory.mjs slice --task zcode', toolSummary: 'Slice memory' },
            },
          ],
          usage: {
            inputTokens: 1200,
            cacheReadTokens: 300,
            cacheWriteTokens: 50,
            outputTokens: 150,
          },
        },
      },
      {
        type: 'model_io',
        sessionId,
        turnId: 'turn-2',
        requestId: 'req-2',
        attempt: 1,
        startedAt: '2026-12-17T10:00:03.000Z',
        completedAt: '2026-12-17T10:00:04.500Z',
        durationMs: 1500,
        model: { modelId: 'glm-4.7', providerId: 'zhipu' },
        request: {
          messages: [
            { role: 'user', content: 'Review the skill and check user preferences' },
            { role: 'assistant', content: [{ type: 'tool_use', id: 'call_skill_1', name: 'read_file' }] },
            { role: 'tool', content: 'ok' },
          ],
        },
        response: {
          finishReason: 'stop',
          modelId: 'glm-4.7-pro',
          text: 'Completed skill and memory review cleanly.',
          toolCalls: [],
          usage: {
            inputTokens: 800,
            cacheReadTokens: 900,
            cacheWriteTokens: 0,
            outputTokens: 90,
          },
        },
      },
    ];

    // First verify intermediate running phase right after turn 1
    const mid = foldRecords([records[0]], sessionId);
    assert.equal(mid.snap.session.host, 'zcode');
    assert.equal(mid.snap.session.phase, 'running');
    assert.equal(mid.snap.session.title, 'Review the skill and check user preferences');
    assert.equal(mid.snap.session.model, 'glm-4.7-pro');

    // Now fold both turns
    const { state, snap } = foldRecords(records, sessionId);
    assert.equal(snap.session.host, 'zcode');
    assert.equal(snap.session.phase, 'idle');
    assert.equal(snap.session.title, 'Review the skill and check user preferences');
    assert.equal(snap.session.model, 'glm-4.7-pro');

    assert.equal(snap.tools.total, 3);
    assert.equal(snap.tools.errors, 0);
    assert.equal(snap.tools.recent.find((t) => t.id === 'call_cmd_3').ms, 2000);

    assert.equal(snap.skills.used.length, 1);
    assert.equal(snap.skills.used[0].skill, 'skill-dispatcher');

    assert.ok(state.memoryActivity.readFiles.has('user/user_prefs.md'));
    assert.equal(state.memoryActivity.commands.length, 1);
    assert.equal(state.memoryActivity.commands[0].action, 'slice');
    assert.equal(snap.memory.sessionReferenced, 1);

    assert.equal(snap.usage.requests, 2);
    assert.equal(snap.usage.input, 2000);
    assert.equal(snap.usage.cacheRead, 1200);
    assert.equal(snap.usage.output, 240);

    assert.equal(state.summary.userTurns, 1);
    assert.equal(state.summary.lastAsk, 'Review the skill and check user preferences');
    assert.equal(state.summary.lastOutcome, 'Completed skill and memory review cleanly.');
  });

  test('handles content-array user prompts, tool errors, fallback ids, and reset()', () => {
    const tr = new ZcodeStepTranslator({ sessionId: 'sess_arr' });

    const rec1 = {
      startedAt: '2026-12-17T10:01:00.000Z',
      completedAt: '2026-12-17T10:01:01.000Z',
      durationMs: 1000,
      turnId: 't1',
      model: { modelId: 'glm-5' },
      request: {
        messages: [
          { role: 'system', content: 'System prompt' },
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Run failing test' },
              { type: 'image', url: 'ignored' },
            ],
          },
        ],
      },
      response: {
        finishReason: 'tool-calls',
        toolCalls: [
          {
            id: 'invalid:id/with spaces',
            name: 'bash',
            input: JSON.stringify({ command: 'node team-memory.mjs status' }),
            isError: true,
          },
          {
            name: 'read',
            input: { file_path: '/repo/skills/orchestra-kit/SKILL.md' },
            error: 'permission denied',
          },
        ],
      },
    };

    const rec2 = {
      completedAt: '2026-12-17T10:01:05.000Z',
      durationMs: 400,
      request: {
        messages: [
          {
            role: 'user',
            content: [{ type: 'text', text: 'Run failing test' }],
          },
          {
            role: 'user',
            content: [{ type: 'input_text', text: 'Check second ask' }],
          },
        ],
      },
      response: {
        finishReason: 'stop',
        text: 'All done.',
        toolCalls: [],
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    };

    const { state, snap } = foldRecords([rec1, rec2], 'sess_arr');
    assert.equal(snap.session.host, 'zcode');
    assert.equal(snap.session.title, 'Run failing test');
    assert.equal(state.summary.lastAsk, 'Check second ask');
    assert.equal(state.summary.userTurns, 2);
    assert.equal(snap.tools.total, 2);
    assert.equal(snap.tools.errors, 2);
    assert.equal(snap.skills.used[0].skill, 'orchestra-kit');
    assert.equal(state.memoryActivity.commands[0].action, 'status');

    // Verify malformed/empty records and reset()
    assert.deepEqual(tr.translate(null), []);
    assert.deepEqual(tr.translate({}), []);
    tr.translate(rec1);
    tr.reset();
    const afterReset = tr.translate(rec2);
    assert.ok(afterReset.some((e) => e.kind === 'session.start' && e.title === 'Run failing test'));
  });
});
