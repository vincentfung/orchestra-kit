import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { probe, runExternal } from '../scripts/run-external.mjs';
import { translateHookPayload } from '../scripts/hook-telemetry.mjs';
import { createHub } from '../lib/dispatch-hub/hub.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('ext-hook-test-');
});

after(() => removeDir(tmp));

describe('run-external runner', () => {
  test('probe finds node and reports missing binary', () => {
    const res = probe([process.execPath, 'definitely-missing-cli-xyz-999']);
    assert.equal(res[0].found, true);
    assert.match(res[0].version, /^v\d+/);
    assert.equal(res[1].found, false);
  });

  test('runExternal pipes prompt, writes redacted log, and emits bot telemetry', async () => {
    const cwd = path.join(tmp, 'proj-ext');
    const home = path.join(tmp, 'home-ext');
    fs.mkdirSync(cwd, { recursive: true });
    const promptFile = path.join(tmp, 'brief.md');
    fs.writeFileSync(promptFile, 'Translate items\nLine 2\n', 'utf8');

    const secret = 'sk-' + 'c'.repeat(24);
    const env = { ...process.env, ANTIGRAVITY_CONVERSATION_ID: '', ORCHESTRA_KIT_HOME: home, ORCHESTRA_KIT_SESSION: 'ext-sess-1' };
    const script = `let s='';process.stdin.on('data',d=>s+=d);process.stdin.on('end',()=>{console.log('GOT:'+s.trim()+' '+${JSON.stringify(secret)});});`;
    const res = await runExternal({
      name: 'job-1',
      cwd,
      promptFile,
      timeoutSec: 20,
      command: [process.execPath, '-e', script],
      env,
    });
    assert.equal(res.code, 0);
    assert.ok(fs.existsSync(res.logFile));
    const logText = fs.readFileSync(res.logFile, 'utf8');
    assert.match(logText, /GOT:Translate items/);
    assert.equal(logText.includes(secret), false);
    assert.ok(logText.includes('[redacted]'));

    const hub = createHub({ env, home, appDir: path.join(tmp, 'none'), memoryDir: path.join(tmp, 'none-mem') });
    const snap = hub.snapshot('ext-sess-1');
    assert.equal(snap.bots.length, 1);
    assert.equal(snap.bots[0].role, 'job-1');
    assert.equal(snap.bots[0].external, true);
    assert.equal(snap.bots[0].status, 'done');
  });

  test('runExternal enforces timeout and exits 124', async () => {
    const cwd = path.join(tmp, 'proj-timeout');
    const home = path.join(tmp, 'home-timeout');
    fs.mkdirSync(cwd, { recursive: true });
    const env = { ...process.env, ANTIGRAVITY_CONVERSATION_ID: '', ORCHESTRA_KIT_HOME: home, ORCHESTRA_KIT_SESSION: 'ext-to' };
    const res = await runExternal({
      name: 'slow-job',
      cwd,
      timeoutSec: 1,
      command: [process.execPath, '-e', 'setTimeout(() => {}, 10000);'],
      env,
    });
    assert.equal(res.code, 124);
    const hub = createHub({ env, home, appDir: path.join(tmp, 'none2'), memoryDir: path.join(tmp, 'none-mem2') });
    const snap = hub.snapshot('ext-to');
    assert.equal(snap.bots[0].status, 'failed');
  });
});

describe('hook-telemetry translator', () => {
  test('translates Antigravity and generic PostToolUse, PostInvocation, Stop, and ignores bad payloads', () => {
    const now = new Date('2026-12-16T00:00:00Z');
    const ok = translateHookPayload('PostToolUse', {
      conversationId: 'conv-hook-1',
      toolCall: { id: 'tc1', name: 'run_command', args: { CommandLine: 'npm test' } },
      stepIdx: 4,
    }, { now });
    assert.equal(ok.length, 2);
    assert.equal(ok[0].kind, 'tool.start');
    assert.equal(ok[0].host, 'antigravity');
    assert.equal(ok[1].kind, 'tool.end');
    assert.equal(ok[1].ok, true);

    const fail = translateHookPayload('PostToolUse', {
      session_id: 'claude-1',
      tool_name: 'Bash',
      tool_input: { CommandLine: 'false' },
      error: 'exit 1',
    }, { now });
    assert.equal(fail[1].ok, false);
    assert.equal(fail[0].host, 'agent');

    const camelFail = translateHookPayload('PostToolUse', {
      session_id: 'claude-2',
      tool_name: 'Bash',
      tool_response: { isError: true },
    }, { now });
    assert.equal(camelFail[1].ok, false);

    const topFail = translateHookPayload('PostToolUse', {
      session_id: 'claude-3',
      tool_name: 'Bash',
      isError: true,
    }, { now });
    assert.equal(topFail[1].ok, false);

    assert.deepEqual(translateHookPayload('PostInvocation', { conversationId: 'c1' }, { now })[0].phase, 'running');
    assert.deepEqual(translateHookPayload('Stop', { conversationId: 'c1' }, { now })[0].phase, 'idle');
    assert.deepEqual(translateHookPayload('PostToolUse', null, { now }), []);
  });
});
