import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  codexSessionsDir,
  codexTranscriptPath,
  CodexStepTranslator,
  listCodexTranscripts,
  readCodexFocusedSession,
  readCodexSessionMeta,
  resolveActiveCodexSession,
  resolveCodexTranscriptFile,
} from '../lib/adapters/transcripts/codex.mjs';
import { applyEvent, buildSnapshot, createState } from '../lib/dispatch-hub/reducer.mjs';
import { normalizeEvent } from '../lib/dispatch-hub/schema.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

const SESS_UUID = '019b1234-5678-7abc-def0-1234567890ab';
const PARENT_UUID = '019b0000-1111-7222-8333-444444444444';

function foldCodexSteps(steps, sessionId = SESS_UUID, now = Date.parse('2026-12-17T14:30:30Z')) {
  const tr = new CodexStepTranslator({ sessionId });
  const state = createState(sessionId);
  const rawEvents = [];
  for (const step of steps) {
    for (const raw of tr.translate(step)) {
      rawEvents.push(raw);
      const ev = normalizeEvent(raw);
      assert.ok(ev, `event rejected by normalizeEvent: ${JSON.stringify(raw)}`);
      applyEvent(state, ev);
    }
  }
  return {
    translator: tr,
    state,
    rawEvents,
    snapshot: buildSnapshot(state, { now }),
  };
}

describe('codex transcript adapter', () => {
  test('translates full Codex 0.174.0 JSONL lifecycle into normalized dispatch snapshot', () => {
    const steps = [
      {
        timestamp: '2026-12-17T14:29:40.000Z',
        ordinal: 0,
        type: 'session_meta',
        payload: {
          id: SESS_UUID,
          cwd: 'D:\\Code-Google Antigra\\orchestra-kit',
          parent_thread_id: PARENT_UUID,
          model_provider: 'openai',
          context_window: 272000,
        },
      },
      {
        timestamp: '2026-12-17T14:29:41.000Z',
        ordinal: 1,
        type: 'turn_context',
        payload: {
          turn_id: 'turn-1',
          cwd: 'D:\\Code-Google Antigra\\orchestra-kit',
          model: 'gpt-5.4',
        },
      },
      {
        timestamp: '2026-12-17T14:29:41.100Z',
        ordinal: 2,
        type: 'event_msg',
        payload: { type: 'task_started' },
      },
      {
        timestamp: '2026-12-17T14:29:41.200Z',
        ordinal: 3,
        type: 'event_msg',
        payload: { type: 'token_count', info: null },
      },
      {
        timestamp: '2026-12-17T14:29:41.300Z',
        ordinal: 4,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [
            {
              type: 'input_text',
              text: '<environment_context>\n<cwd>D:\\Code-Google Antigra\\orchestra-kit</cwd>\n</environment_context>',
            },
            {
              type: 'input_text',
              text: 'Implement the Codex adapter and verify tests',
            },
          ],
        },
      },
      {
        timestamp: '2026-12-17T14:29:42.000Z',
        ordinal: 5,
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'read_file',
          call_id: 'call_skill_1',
          arguments: JSON.stringify({
            Path: 'C:\\Users\\user\\.agents\\skills\\skill-dispatcher\\SKILL.md',
          }),
        },
      },
      {
        timestamp: '2026-12-17T14:29:42.500Z',
        ordinal: 6,
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_skill_1',
          output: '# Skill Dispatcher\n...',
        },
      },
      {
        timestamp: '2026-12-17T14:29:43.000Z',
        ordinal: 7,
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'exec_command',
          call_id: 'call_exec_1',
          input: JSON.stringify({
            cmd: 'node skills/team-memory/scripts/team-memory.mjs slice --task codex',
          }),
        },
      },
      {
        timestamp: '2026-12-17T14:29:44.250Z',
        ordinal: 8,
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_exec_1',
          output: 'Process exited with code 0\nOutput:\nsliced',
        },
      },
      {
        timestamp: '2026-12-17T14:29:45.000Z',
        ordinal: 9,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 1200,
              cached_input_tokens: 800,
              output_tokens: 150,
              reasoning_output_tokens: 40,
              total_tokens: 1350,
            },
            total_token_usage: {
              input_tokens: 1200,
              cached_input_tokens: 800,
              output_tokens: 150,
              reasoning_output_tokens: 40,
              total_tokens: 1350,
            },
          },
        },
      },
      // Duplicate total_token_usage notification should not double-count
      {
        timestamp: '2026-12-17T14:29:45.100Z',
        ordinal: 10,
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            last_token_usage: {
              input_tokens: 1200,
              cached_input_tokens: 800,
              output_tokens: 150,
              total_tokens: 1350,
            },
            total_token_usage: {
              input_tokens: 1200,
              cached_input_tokens: 800,
              output_tokens: 150,
              total_tokens: 1350,
            },
          },
        },
      },
      {
        timestamp: '2026-12-17T14:29:46.000Z',
        ordinal: 11,
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'assistant',
          content: [{ type: 'output_text', text: 'Working on tests next.' }],
        },
      },
      {
        timestamp: '2026-12-17T14:29:47.000Z',
        ordinal: 12,
        type: 'event_msg',
        payload: {
          type: 'task_complete',
          last_agent_message: 'Codex adapter and tests completed.',
        },
      },
    ];

    const { translator, state, rawEvents, snapshot } = foldCodexSteps(steps);

    assert.equal(snapshot.session.host, 'codex');
    assert.equal(snapshot.session.workspace, 'D:\\Code-Google Antigra\\orchestra-kit');
    assert.equal(snapshot.session.model, 'gpt-5.4');
    assert.equal(snapshot.session.title, 'Implement the Codex adapter and verify tests');
    assert.equal(snapshot.session.phase, 'idle');
    assert.equal(translator.parentThreadId, PARENT_UUID);
    assert.equal(translator.meta.parentThreadId, PARENT_UUID);
    assert.equal(translator.meta.contextWindow, 272000);

    assert.equal(snapshot.tools.total, 2);
    assert.equal(snapshot.tools.errors, 0);
    const execTool = snapshot.tools.recent.find((t) => t.name === 'exec_command');
    assert.ok(execTool);
    assert.equal(execTool.ok, true);
    assert.equal(execTool.ms, 1250);
    const readTool = snapshot.tools.recent.find((t) => t.name === 'read_file');
    assert.ok(readTool);
    assert.equal(readTool.ms, 500);
    assert.equal(readTool.summary, 'skill-dispatcher/SKILL.md');

    assert.equal(snapshot.skills.used[0].skill, 'skill-dispatcher');
    assert.equal(state.memoryActivity.commands.length, 1);
    assert.equal(state.memoryActivity.commands[0].action, 'slice');

    assert.equal(snapshot.usage.requests, 1);
    assert.equal(snapshot.usage.input, 400);
    assert.equal(snapshot.usage.cacheRead, 800);
    assert.equal(snapshot.usage.output, 150);
    assert.equal(snapshot.usage.lastModel, 'gpt-5.4');

    assert.equal(state.summary.lastAsk, 'Implement the Codex adapter and verify tests');
    assert.equal(state.summary.lastOutcome, 'Codex adapter and tests completed.');
    assert.ok(rawEvents.every((e) => e.host === 'codex'));
  });

  test('detects memory reads, team-memory inject, second user turn preserving title, and total_token_usage deltas', () => {
    const steps = [
      {
        timestamp: '2026-12-17T15:00:00Z',
        type: 'turn_context',
        payload: { model: 'gpt-5-codex', cwd: '/repo', turn_id: 't1' },
      },
      {
        timestamp: '2026-12-17T15:00:01Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: '[team-memory] Shared memory index: MEMORY.md\nFirst request',
        },
      },
      {
        timestamp: '2026-12-17T15:00:02Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'exec_command',
          call_id: 'c_mem',
          input: JSON.stringify({ cmd: 'cat /home/user/.agents/memory/user/user_pref.md' }),
        },
      },
      {
        timestamp: '2026-12-17T15:00:02.100Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'c_mem',
          output: '# Preference',
        },
      },
      {
        timestamp: '2026-12-17T15:00:03Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 500, cached_input_tokens: 200, output_tokens: 50, total_tokens: 550 },
          },
        },
      },
      {
        timestamp: '2026-12-17T15:00:04Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: 'Follow-up ask',
        },
      },
      {
        timestamp: '2026-12-17T15:00:05Z',
        type: 'event_msg',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 900, cached_input_tokens: 500, output_tokens: 90, total_tokens: 990 },
          },
        },
      },
    ];

    const { state, snapshot } = foldCodexSteps(steps, 'sess-delta');
    assert.equal(state.memoryActivity.injected, true);
    assert.ok(state.memoryActivity.readFiles.has('user/user_pref.md'));
    assert.equal(snapshot.session.title, '[team-memory] Shared memory index: MEMORY.md First request');
    assert.equal(state.summary.lastAsk, 'Follow-up ask');
    assert.equal(state.summary.userTurns, 2);

    assert.equal(snapshot.usage.requests, 2);
    // Turn 1: 300 uncached + 200 cache + 50 output; Turn 2 delta: 100 uncached + 300 cache + 40 output
    assert.equal(snapshot.usage.input, 400);
    assert.equal(snapshot.usage.cacheRead, 500);
    assert.equal(snapshot.usage.output, 90);
  });

  test('detects tool error patterns and handles plain-string custom_tool_call args', () => {
    const steps = [
      {
        timestamp: '2026-12-17T16:00:00.000Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call',
          name: 'apply_patch',
          call_id: 'call_patch',
          input: '*** Begin Patch\n*** Update File: lib/a.mjs\n*** End Patch',
        },
      },
      {
        timestamp: '2026-12-17T16:00:00.300Z',
        type: 'response_item',
        payload: {
          type: 'custom_tool_call_output',
          call_id: 'call_patch',
          output: 'error: patch failed to apply',
        },
      },
      {
        timestamp: '2026-12-17T16:00:01.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'mcp_tool',
          call_id: 'call_mcp',
          arguments: '{"action":"ping"}',
        },
      },
      {
        timestamp: '2026-12-17T16:00:01.150Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_mcp',
          output: '{"isError": true, "message": "timeout"}',
        },
      },
      {
        timestamp: '2026-12-17T16:00:02.000Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'exec_command',
          call_id: 'call_cmd',
          arguments: '{"cmd":"npm test"}',
        },
      },
      {
        timestamp: '2026-12-17T16:00:02.400Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_cmd',
          output: 'exit code: 2\nTests failed',
        },
      },
    ];

    const { snapshot } = foldCodexSteps(steps, 'sess-err');
    assert.equal(snapshot.tools.total, 3);
    assert.equal(snapshot.tools.errors, 3);
    assert.equal(snapshot.tools.recent.find((t) => t.id === 'call_patch').ms, 300);
    assert.equal(snapshot.tools.recent.find((t) => t.id === 'call_mcp').ok, false);
    assert.equal(snapshot.tools.recent.find((t) => t.id === 'call_cmd').ok, false);
  });

  test('ignores malformed/unknown steps and resets internal state cleanly', () => {
    const tr = new CodexStepTranslator({ sessionId: 'c1' });
    assert.deepEqual(tr.translate(null), []);
    assert.deepEqual(tr.translate({ type: 'unknown', payload: {} }), []);
    assert.deepEqual(tr.translate({ type: 'event_msg' }), []);
    assert.deepEqual(tr.translate({ type: 'response_item', payload: { type: 'function_call_output', output: 'orphan' } }), []);

    tr.translate({ type: 'turn_context', payload: { model: 'gpt-5.4', cwd: '/proj' } });
    tr.translate({ type: 'response_item', payload: { type: 'message', role: 'user', content: 'Hello' } });
    assert.equal(tr.model, 'gpt-5.4');
    assert.equal(tr.titleSet, true);

    tr.reset();
    assert.equal(tr.model, '');
    assert.equal(tr.workspace, '');
    assert.equal(tr.titleSet, false);
    assert.equal(tr.pendingCalls.size, 0);
    assert.equal(tr.prevTotalUsage, null);
  });

  test('codexSessionsDir, listCodexTranscripts and codexTranscriptPath discover and sort nested rollouts', () => {
    const root = makeTempDir('codex-test-');
    try {
      assert.equal(
        codexSessionsDir({ CODEX_SESSIONS_DIR: path.join(root, 'override') }),
        path.resolve(root, 'override'),
      );
      assert.equal(
        codexSessionsDir({ CODEX_HOME: path.join(root, 'home') }),
        path.join(root, 'home', 'sessions'),
      );

      const sessionsDir = path.join(root, 'sessions');
      const oldUuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const newUuid = '11111111-2222-4333-8444-555555555555';

      const oldFile = path.join(sessionsDir, '2026', '12', '15', `rollout-2026-12-15T10-00-00-${oldUuid}.jsonl`);
      const newFile = path.join(sessionsDir, '2026', '12', '17', `rollout-2026-12-17T14-00-00-${newUuid}.jsonl`);
      const baseFile = path.join(sessionsDir, 'rollout-custom-tag.jsonl');
      const tooDeepFile = path.join(sessionsDir, 'a', 'b', 'c', 'd', 'e', 'rollout-too-deep.jsonl');

      for (const f of [oldFile, newFile, baseFile, tooDeepFile]) {
        fs.mkdirSync(path.dirname(f), { recursive: true });
        fs.writeFileSync(f, '{}\n');
      }

      const now = Date.now();
      fs.utimesSync(oldFile, new Date(now - 5000), new Date(now - 5000));
      fs.utimesSync(baseFile, new Date(now - 2000), new Date(now - 2000));
      fs.utimesSync(newFile, new Date(now), new Date(now));

      const listed = listCodexTranscripts(sessionsDir);
      assert.deepEqual(
        listed.map((x) => x.id),
        [newUuid, 'rollout-custom-tag', oldUuid],
      );
      assert.equal(listCodexTranscripts(sessionsDir, { limit: 2 }).length, 2);
      assert.deepEqual(listCodexTranscripts(path.join(root, 'missing')), []);

      assert.equal(codexTranscriptPath(sessionsDir, oldUuid), oldFile);
      assert.equal(
        codexTranscriptPath(sessionsDir, 'missing-id'),
        path.join(sessionsDir, 'rollout-missing-id.jsonl'),
      );
    } finally {
      removeDir(root);
    }
  });

  test('does not false-positive multiline error: file contents and bounds pendingCalls', () => {
    const tr = new CodexStepTranslator({ sessionId: 'codex-edge' });
    tr.translate({ timestamp: '2026-12-17T10:00:00Z', type: 'response_item', payload: { type: 'function_call', name: 'read_file', call_id: 'c_doc', arguments: '{}' } });
    const out = tr.translate({ timestamp: '2026-12-17T10:00:01Z', type: 'response_item', payload: { type: 'function_call_output', call_id: 'c_doc', output: 'line 1 docs\nerror: example docs text' } });
    assert.equal(out.find((e) => e.kind === 'tool.end').ok, true);

    for (let i = 0; i < 230; i += 1) {
      tr.translate({ timestamp: '2026-12-17T10:00:02Z', type: 'response_item', payload: { type: 'function_call', name: 'bash', call_id: `c_${i}`, arguments: '{}' } });
    }
    assert.ok(tr.pendingCalls.size <= 200);
  });

  test('recognizes Codex 0.179 native subagents, notifications, collab events, MCP/patch/shell events, and contextWindow', () => {
    const childA = '01a2a5fa-546d-7720-8e32-9e58f6bb26be';
    const childB = '01a2a5fa-8fad-78f0-be9f-cf4f7fa837ea';
    const childC = '01a2a5fa-c576-7760-a826-f837a00c1b66';
    const steps = [
      {
        timestamp: '2026-12-24T02:55:00Z',
        type: 'event_msg',
        payload: { type: 'task_started', model_context_window: 258400 },
      },
      {
        timestamp: '2026-12-24T02:55:01Z',
        type: 'event_msg',
        payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-6.3-astra' } },
      },
      {
        timestamp: '2026-12-24T02:55:02Z',
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Run parallel review' }] },
      },
      // world_state announces subagents
      {
        timestamp: '2026-12-24T02:56:54Z',
        type: 'world_state',
        state: {
          environments: {
            subagents: `- ${childA}: Carver\n- ${childB}: Bernoulli`,
          },
        },
      },
      // spawn_agent + output links childC
      {
        timestamp: '2026-12-24T02:56:55Z',
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'multi_agent_v1__spawn_agent',
          call_id: 'call_spawn_c',
          arguments: JSON.stringify({ agent_type: 'qa', message: 'T3 verify QC rules' }),
        },
      },
      {
        timestamp: '2026-12-24T02:56:56Z',
        type: 'response_item',
        payload: {
          type: 'function_call_output',
          call_id: 'call_spawn_c',
          output: [{ type: 'input_text', text: JSON.stringify({ agent_id: childC, nickname: 'Lovelace' }) }],
        },
      },
      // subagent_notification must finish childA WITHOUT polluting title/lastAsk/userTurns
      {
        timestamp: '2026-12-24T02:57:47Z',
        type: 'response_item',
        payload: {
          type: 'message',
          role: 'user',
          content: [{
            type: 'input_text',
            text: `<subagent_notification>\n${JSON.stringify({ agent_path: childA, status: { completed: 'Dose verified.' } })}\n</subagent_notification>`,
          }],
        },
      },
      // collab_waiting_end marks childB failed
      {
        timestamp: '2026-12-24T02:57:50Z',
        type: 'event_msg',
        payload: { type: 'collab_waiting_end', statuses: { [childB]: { errored: 'timeout' } } },
      },
      // collab_close_end finishes childC
      {
        timestamp: '2026-12-24T02:57:55Z',
        type: 'event_msg',
        payload: { type: 'collab_close_end', receiver_thread_id: childC },
      },
      // mcp_tool_call_end (orchestra_skill_route extracts primary skill)
      {
        timestamp: '2026-12-24T02:58:00Z',
        type: 'event_msg',
        payload: {
          type: 'mcp_tool_call_end',
          call_id: 'mcp-1',
          invocation: { server: 'orchestra-kit', tool: 'orchestra_skill_route', arguments: { query: 'qa' } },
          duration: { secs: 0, nanos: 72_000_000 },
          result: {
            Ok: {
              content: [{
                type: 'text',
                text: JSON.stringify({ subtasks: [{ query: 'qa', primary: { name: 'team-reviewer' } }] }),
              }],
            },
          },
        },
      },
      // patch_apply_end
      {
        timestamp: '2026-12-24T02:58:01Z',
        type: 'event_msg',
        payload: {
          type: 'patch_apply_end',
          call_id: 'patch-1',
          success: true,
          changes: { 'src/app.html': { update: true } },
        },
      },
      // item_completed CommandExecution
      {
        timestamp: '2026-12-24T02:58:02Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'CommandExecution', id: 'cmd-1', command: ['cmd', 'node --test'], exit_code: 0 },
        },
      },
    ];

    const { translator, state, snapshot } = foldCodexSteps(steps, 'parent-0179');
    assert.equal(translator.contextWindow, 258400);
    assert.equal(snapshot.session.model, 'gpt-6.3-astra');
    assert.equal(snapshot.session.title, 'Run parallel review');
    assert.equal(state.summary.userTurns, 1);
    assert.equal(state.summary.lastAsk, 'Run parallel review');

    assert.equal(snapshot.bots.length, 3);
    const bA = snapshot.bots.find((b) => b.childSession === childA);
    const bB = snapshot.bots.find((b) => b.childSession === childB);
    const bC = snapshot.bots.find((b) => b.childSession === childC);
    assert.equal(bA.role, 'Carver');
    assert.equal(bA.status, 'done');
    assert.match(bA.note, /Dose verified/);
    assert.equal(bB.role, 'Bernoulli');
    assert.equal(bB.status, 'failed');
    assert.equal(bB.note, 'timeout');
    assert.equal(bC.role, 'Lovelace');
    assert.equal(bC.status, 'done');
    assert.equal(bC.task, 'T3 verify QC rules');

    assert.equal(snapshot.skills.used[0].skill, 'team-reviewer');
    assert.ok(snapshot.tools.recent.some((t) => t.name === 'orchestra_skill_route' && t.ms === 72));
    assert.ok(snapshot.tools.recent.some((t) => t.name === 'apply_patch' && t.summary === 'app.html'));
    assert.ok(snapshot.tools.recent.some((t) => t.name === 'shell' && t.ok === true));
  });

  test('readCodexSessionMeta and resolveActiveCodexSession skip subagents and propagate workspace roots', () => {
    const root = makeTempDir('codex-meta-');
    try {
      const sessionsDir = path.join(root, 'sessions', '2026', '12', '24');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const parentId = '019e201e-4b3a-7443-b36f-5ed1d25ba0d6';
      const otherId = '019f117c-e23c-7321-b94f-ff3e03f60669';
      const childId = '01a2a5fa-c576-7760-a826-f837a00c1b66';
      const projDir = path.join(root, 'proj-target');
      const otherDir = path.join(root, 'proj-other');

      const parentFile = path.join(sessionsDir, `rollout-2026-05-13T10-00-00-${parentId}.jsonl`);
      const otherFile = path.join(sessionsDir, `rollout-2026-06-01T10-00-00-${otherId}.jsonl`);
      const childFile = path.join(sessionsDir, `rollout-2026-12-24T10-00-00-${childId}.jsonl`);

      fs.writeFileSync(parentFile, JSON.stringify({
        type: 'session_meta',
        payload: { id: parentId, cwd: projDir, model_provider: 'openai' },
      }) + '\n');
      fs.writeFileSync(otherFile, JSON.stringify({
        type: 'session_meta',
        payload: { id: otherId, cwd: otherDir, model_provider: 'openai' },
      }) + '\n');
      fs.writeFileSync(childFile, JSON.stringify({
        type: 'session_meta',
        payload: {
          id: childId,
          session_id: parentId,
          parent_thread_id: parentId,
          cwd: projDir,
          thread_source: 'subagent',
          agent_nickname: 'Lovelace',
          agent_role: 'worker',
          source: { subagent: { thread_spawn: { parent_thread_id: parentId, agent_nickname: 'Lovelace', agent_role: 'worker' } } },
        },
      }) + '\n');

      const meta = readCodexSessionMeta(childFile);
      assert.equal(meta.isSubagent, true);
      assert.equal(meta.parentThreadId, parentId);
      assert.equal(meta.agentNickname, 'Lovelace');
      assert.equal(meta.agentRole, 'worker');

      const nowMs = Date.now();
      fs.utimesSync(otherFile, new Date(nowMs - 5000), new Date(nowMs - 5000));
      fs.utimesSync(parentFile, new Date(nowMs - 120_000), new Date(nowMs - 120_000));
      fs.utimesSync(childFile, new Date(nowMs - 1000), new Date(nowMs - 1000));

      const env = { CODEX_SESSIONS_DIR: path.join(root, 'sessions') };
      assert.equal(resolveActiveCodexSession({ env, projectDir: projDir, nowMs }), parentId);
      assert.equal(resolveActiveCodexSession({ env, nowMs }), parentId);
    } finally {
      removeDir(root);
    }
  });

  test('translates context_compacted and token_count rate_limits even when info is null', () => {
    const tr = new CodexStepTranslator({ sessionId: 'c-quota' });
    const ev1 = tr.translate({
      timestamp: '2026-12-28T10:00:00Z',
      type: 'event_msg',
      payload: { type: 'context_compacted' },
    });
    assert.equal(ev1.length, 1);
    assert.equal(ev1[0].kind, 'context.event');
    assert.equal(ev1[0].action, 'compact');

    const ev2 = tr.translate({
      timestamp: '2026-12-28T10:00:01Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: null,
        rate_limits: {
          primary: { used_percent: 24.5, window_minutes: 300, resets_at: 1798500000 },
          secondary: { used_percent: 61, window_minutes: 10080, resets_at: 1798900000 },
        },
      },
    });
    assert.equal(ev2.length, 1);
    assert.equal(ev2[0].kind, 'quota.update');
    assert.equal(ev2[0].windows.length, 2);
    assert.equal(ev2[0].windows[0].label, '5h');
    assert.equal(ev2[0].windows[0].remainingPct, 75.5);
    assert.equal(ev2[0].windows[1].label, '7d');
    assert.equal(ev2[0].windows[1].remainingPct, 39);

    // Duplicate rate_limits should be deduplicated
    const ev3 = tr.translate({
      timestamp: '2026-12-28T10:00:02Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: null,
        rate_limits: {
          primary: { used_percent: 24.5, window_minutes: 300, resets_at: 1798500000 },
          secondary: { used_percent: 61, window_minutes: 10080, resets_at: 1798900000 },
        },
      },
    });
    assert.equal(ev3.length, 0);

    // Out-of-range finite resets_at must degrade to null instead of throwing RangeError
    const ev4 = tr.translate({
      timestamp: '2026-12-28T10:00:03Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: null,
        rate_limits: { primary: { used_percent: 30, window_minutes: 300, resets_at: 1e20 } },
      },
    });
    assert.equal(ev4.length, 1);
    assert.equal(ev4[0].windows[0].resetsAt, null);
  });

  test('does not leak model_provider as model and forwards spawn_agent args.model', () => {
    const tr = new CodexStepTranslator({ sessionId: 'sess-provider' });
    const metaEvs = tr.translate({
      timestamp: '2026-12-29T05:00:00Z',
      type: 'session_meta',
      payload: { id: 'sess-provider', cwd: '/repo', model_provider: 'openai' },
    });
    const startEv = metaEvs.find((e) => e.kind === 'session.start');
    assert.ok(startEv);
    assert.equal(startEv.model, '');

    const spawnEvs = tr.translate({
      timestamp: '2026-12-29T05:00:01Z',
      type: 'response_item',
      payload: {
        type: 'function_call',
        name: 'spawn_agent',
        call_id: 'sp-1',
        arguments: JSON.stringify({ nickname: 'Scout', agent_type: 'worker', model: 'gpt-5-mini', message: 'Check files' }),
      },
    });
    const botStart = spawnEvs.find((e) => e.kind === 'bot.start');
    assert.ok(botStart);
    assert.equal(botStart.model, 'gpt-5-mini');
  });

  test('readCodexFocusedSession reads desktop-last-route-v1 with cache invalidation and resolveCodexTranscriptFile uses state_5.sqlite fast path', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const root = makeTempDir('codex-focus-');
    try {
      const sessionsDir = path.join(root, 'sessions');
      fs.mkdirSync(sessionsDir, { recursive: true });
      const gsDb = path.join(root, '.codex-global-state.sqlite');
      const idA = '019e201e-4b3a-7443-b36f-5ed1d25ba0d6';
      const idB = '01a2c0e0-49e0-7460-9b1a-8f749af27959';

      const db = new DatabaseSync(gsDb);
      db.exec('CREATE TABLE settings (scope TEXT, key TEXT, value TEXT);');
      db.prepare('INSERT INTO settings (scope, key, value) VALUES (?, ?, ?)').run(
        'global',
        'desktop-last-route-v1',
        JSON.stringify({ route: `/local/${idA}` }),
      );
      db.close();
      assert.equal(readCodexFocusedSession(sessionsDir), idA);

      // Mutate route + bump mtime so stat fingerprint invalidates cleanly
      const db2 = new DatabaseSync(gsDb);
      db2.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
        JSON.stringify({ route: `/local/${idB}` }),
        'desktop-last-route-v1',
      );
      db2.close();
      const bump = new Date(Date.now() + 2000);
      fs.utimesSync(gsDb, bump, bump);
      assert.equal(readCodexFocusedSession(sessionsDir), idB);

      // Non-thread route returns ''
      const db3 = new DatabaseSync(gsDb);
      db3.prepare('UPDATE settings SET value = ? WHERE key = ?').run(
        JSON.stringify({ route: '/home' }),
        'desktop-last-route-v1',
      );
      db3.close();
      const bump2 = new Date(Date.now() + 4000);
      fs.utimesSync(gsDb, bump2, bump2);
      assert.equal(readCodexFocusedSession(sessionsDir), '');

      // Fast path via state_5.sqlite strips Windows \\?\ prefix
      const rolloutFile = path.join(sessionsDir, `rollout-2026-12-29-${idB}.jsonl`);
      fs.writeFileSync(rolloutFile, '{"type":"session_meta","payload":{"id":"' + idB + '"}}\n');
      const s5Db = new DatabaseSync(path.join(root, 'state_5.sqlite'));
      s5Db.exec('CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT);');
      s5Db.prepare('INSERT INTO threads (id, rollout_path) VALUES (?, ?)').run(idB, `\\\\?\\${rolloutFile}`);
      s5Db.close();
      assert.equal(resolveCodexTranscriptFile(sessionsDir, idB), rolloutFile);
    } finally {
      removeDir(root);
    }
  });
});
