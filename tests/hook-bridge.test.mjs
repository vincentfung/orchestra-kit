import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';
import { detectHost, handleHookEvent } from '../lib/adapters/hook-bridge.mjs';
import { discoverSkillRoots } from '../skills/skill-dispatcher/scripts/skill-catalog.mjs';
import { main as runExternalMain, runExternal } from '../scripts/run-external.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BRIDGE_CLI = path.join(REPO_ROOT, 'scripts', 'hook-bridge.mjs');

let tmp;

before(() => {
  tmp = makeTempDir('hook-bridge-test-');
});

after(() => removeDir(tmp));

function readNdjson(file) {
  return fs.readFileSync(file, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function baseEnv(name, extra = {}) {
  const root = path.join(tmp, name);
  const home = path.join(root, 'home');
  const kit = path.join(root, 'kit');
  const mem = path.join(root, 'mem');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(kit, { recursive: true });
  fs.mkdirSync(mem, { recursive: true });
  return {
    HOME: home,
    USERPROFILE: home,
    ORCHESTRA_KIT_HOME: kit,
    SHARED_MEMORY_DIR: mem,
    ORCHESTRA_KIT_NO_AUTO_PROMOTE: '1',
    ...extra,
  };
}

describe('hook-bridge: detectHost', () => {
  test('prefers explicit host, normalizes aliases, checks env markers, and falls back to payload hints', () => {
    assert.equal(detectHost('deepseek-harness', {}, {}), 'dsh');
    assert.equal(detectHost('codex', { conversationId: 'c1' }, { ZCODE_SESSION_ID: 'z1' }), 'codex');
    assert.equal(detectHost('auto', {}, { ANTIGRAVITY_CONVERSATION_ID: 'c1', ORCHESTRA_KIT_HOST_SCOPE: 'codex' }), 'codex');
    assert.equal(detectHost('auto', {}, { ANTIGRAVITY_CONVERSATION_ID: 'c1' }), 'antigravity');
    assert.equal(detectHost('auto', {}, { ANTIGRAVITY_CONVERSATION_ID: '', CODEX_THREAD_ID: 't1' }), 'codex');
    assert.equal(detectHost('auto', {}, { ZCODE_HOME: '/tmp/z' }), 'zcode');
    assert.equal(detectHost('auto', {}, { DSH_PROFILE: 'default' }), 'dsh');
    assert.equal(detectHost('auto', { conversationId: 'conv-1' }, {}), 'antigravity');
    assert.equal(detectHost('auto', { session_id: 's1', hook_event_name: 'Stop' }, {}), 'agent');
  });
});

describe('hook-bridge: session-start, post-tool, post-invocation, stop across hosts', () => {
  for (const host of ['antigravity', 'codex', 'zcode', 'dsh']) {
    test(`session-start emits memory.activity into events/${host}/ and formats output for ${host}`, () => {
      const env = baseEnv(`ss-${host}`);
      fs.writeFileSync(path.join(env.SHARED_MEMORY_DIR, 'MEMORY.md'), '# Memory Index\n\n- [Rule](user/rule.md) - Be concise\n', 'utf8');

      const sessId = `sess-${host}-1`;
      const payload = host === 'antigravity'
        ? { conversationId: sessId }
        : { session_id: sessId };

      const out = handleHookEvent({
        host,
        event: 'session-start',
        stdinText: JSON.stringify(payload),
        env,
        now: new Date('2026-12-17T00:00:00Z'),
      });

      if (host === 'antigravity') {
        assert.ok(Array.isArray(out.injectSteps));
        assert.match(out.injectSteps[0].systemMessage.systemMessage, /\[team-memory\]/);
        assert.equal(out.hookSpecificOutput, undefined);
      } else {
        assert.equal(out.hookSpecificOutput?.hookEventName, 'SessionStart');
        assert.match(out.hookSpecificOutput?.additionalContext, /\[team-memory\]/);
        assert.equal(out.injectSteps, undefined);
      }

      const evFile = path.join(env.ORCHESTRA_KIT_HOME, 'telemetry', 'events', host, `${sessId}.ndjson`);
      assert.ok(fs.existsSync(evFile), `expected partitioned event file ${evFile}`);
      const events = readNdjson(evFile);
      assert.equal(events.length, 1);
      assert.equal(events[0].kind, 'memory.activity');
      assert.equal(events[0].action, 'inject');
      assert.equal(events[0].target, 'MEMORY.md');
      assert.equal(events[0].host, host);
    });

    test(`post-tool normalizes payload and emits tool.start + tool.end into events/${host}/`, () => {
      const env = baseEnv(`pt-${host}`);
      const sessId = `sess-tool-${host}`;
      const payload = host === 'antigravity'
        ? {
            conversationId: sessId,
            toolCall: { id: 'tc-42', name: 'run_command', args: { CommandLine: 'npm test' } },
          }
        : {
            session_id: sessId,
            tool_name: 'Bash',
            tool_input: { CommandLine: 'node --test' },
            call_id: 'call-99',
            tool_response: { is_error: host === 'dsh' },
          };

      const out = handleHookEvent({
        host,
        event: 'PostToolUse',
        stdinText: JSON.stringify(payload),
        env,
        now: new Date('2026-12-17T01:00:00Z'),
      });
      assert.deepEqual(out, {});

      const evFile = path.join(env.ORCHESTRA_KIT_HOME, 'telemetry', 'events', host, `${sessId}.ndjson`);
      assert.ok(fs.existsSync(evFile));
      const events = readNdjson(evFile);
      assert.equal(events.length, 2);
      assert.equal(events[0].kind, 'tool.start');
      assert.equal(events[1].kind, 'tool.end');
      assert.equal(events[0].id, events[1].id);
      assert.equal(events[0].host, host);
      assert.equal(events[1].ok, host !== 'dsh');
    });

    test(`stop writes redacted inbox note (agent: ${host}) and emits idle telemetry into events/${host}/`, () => {
      const env = baseEnv(`stop-${host}`);
      const sessId = `sess-stop-${host}`;
      const proj = path.join(tmp, `proj-${host}`);
      fs.mkdirSync(proj, { recursive: true });
      const secret = 'sk-' + 'a'.repeat(24);

      let payload;
      if (host === 'antigravity') {
        const transcript = path.join(tmp, `tr-${host}.jsonl`);
        fs.writeFileSync(transcript, [
          JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ id: '1' }, { id: '2' }], content: `Done using ${secret}` }),
        ].join('\n') + '\n', 'utf8');
        payload = {
          conversationId: sessId,
          cwd: proj,
          transcriptPath: transcript,
          terminationReason: 'NO_TOOL_CALL',
          fullyIdle: true,
          lastUserInput: 'Finish task',
        };
      } else {
        payload = {
          session_id: sessId,
          cwd: proj,
          lastUserInput: 'Implement feature',
          last_agent_message: `Shipped feature cleanly (${secret})`,
        };
      }

      const out = handleHookEvent({
        host,
        event: 'Stop',
        stdinText: JSON.stringify(payload),
        env,
        now: new Date('2026-12-17T02:00:00Z'),
      });
      assert.deepEqual(out, {});

      const evFile = path.join(env.ORCHESTRA_KIT_HOME, 'telemetry', 'events', host, `${sessId}.ndjson`);
      assert.ok(fs.existsSync(evFile));
      const events = readNdjson(evFile);
      assert.ok(events.some((e) => e.kind === 'session.phase' && e.phase === 'idle' && e.host === host));
      if (host !== 'antigravity') {
        const sum = events.find((e) => e.kind === 'session.summary');
        assert.ok(sum);
        assert.equal(sum.lastAsk, 'Implement feature');
        assert.equal(sum.lastOutcome.includes(secret), false);
      }

      const day = new Date().toISOString().slice(0, 10);
      const inboxNote = path.join(env.SHARED_MEMORY_DIR, 'inbox', day, `${host}-notes.md`);
      assert.ok(fs.existsSync(inboxNote), `expected inbox capture at ${inboxNote}`);
      const noteText = fs.readFileSync(inboxNote, 'utf8');
      assert.match(noteText, new RegExp(`agent=${host}`));
      assert.equal(noteText.includes(secret), false);
      assert.match(noteText, /\[REDACTED_SECRET\]/);
    });
  }

  test('post-invocation emits session.phase running into host-scoped dir', () => {
    const env = baseEnv('post-inv');
    const out = handleHookEvent({
      host: 'zcode',
      event: 'PostInvocation',
      stdinText: JSON.stringify({ session_id: 'zc-inv-1' }),
      env,
    });
    assert.deepEqual(out, {});
    const evFile = path.join(env.ORCHESTRA_KIT_HOME, 'telemetry', 'events', 'zcode', 'zc-inv-1.ndjson');
    const events = readNdjson(evFile);
    assert.equal(events[0].kind, 'session.phase');
    assert.equal(events[0].phase, 'running');
    assert.equal(events[0].host, 'zcode');
  });

  test('malformed stdin fails open with {} across all hosts and CLI exits 0', () => {
    for (const host of ['antigravity', 'codex', 'zcode', 'dsh']) {
      const env = baseEnv(`bad-${host}`);
      for (const event of ['session-start', 'post-tool', 'post-invocation', 'stop']) {
        const out = handleHookEvent({ host, event, stdinText: '{not valid json', env });
        assert.deepEqual(out, {});
      }
      const cli = spawnSync(process.execPath, [BRIDGE_CLI, '--host', host, '--event', 'post-tool'], {
        input: '{broken json\n',
        encoding: 'utf8',
        env: { ...process.env, ...env },
        windowsHide: true,
      });
      assert.equal(cli.status, 0);
      assert.equal(cli.stdout.trim(), '{}');
    }

    const env = baseEnv('cli-ss');
    fs.writeFileSync(path.join(env.SHARED_MEMORY_DIR, 'MEMORY.md'), '# Memory Index\n- [Item](user/a.md)\n', 'utf8');
    const cli = spawnSync(process.execPath, [BRIDGE_CLI, '--host', 'deepseek-harness', 'SessionStart'], {
      input: JSON.stringify({ session_id: 'dsh-cli-1' }),
      encoding: 'utf8',
      env: { ...process.env, ...env },
      windowsHide: true,
    });
    assert.equal(cli.status, 0);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(parsed.hookSpecificOutput?.hookEventName, 'SessionStart');
    assert.match(parsed.hookSpecificOutput?.additionalContext, /MANDATORY/i);
    assert.ok(fs.existsSync(path.join(env.ORCHESTRA_KIT_HOME, 'telemetry', 'events', 'dsh', 'dsh-cli-1.ndjson')));
  });

  test('rejects path-traversal host strings in normalizeHost / detectHost', () => {
    assert.equal(detectHost('../../evil', {}, {}), 'agent');
    assert.equal(detectHost('..', {}, {}), 'agent');
    assert.equal(detectHost('.', {}, {}), 'agent');
  });

  test('post-tool detects camelCase isError across tool_response, result, and top-level payload', () => {
    const cases = [
      { label: 'tool_response-isError', extra: { tool_response: { isError: true } } },
      { label: 'result-isError', extra: { result: { isError: true } } },
      { label: 'result-is_error', extra: { result: { is_error: true } } },
      { label: 'top-isError', extra: { isError: true } },
      { label: 'top-is_error', extra: { is_error: true } },
    ];
    for (const c of cases) {
      const env = baseEnv(`pt-err-${c.label}`);
      const sessId = `sess-${c.label}`;
      handleHookEvent({
        host: 'codex',
        event: 'PostToolUse',
        stdinText: JSON.stringify({
          session_id: sessId,
          tool_name: 'Bash',
          call_id: `call-${c.label}`,
          ...c.extra,
        }),
        env,
        now: new Date('2026-12-17T01:05:00Z'),
      });
      const evFile = path.join(env.ORCHESTRA_KIT_HOME, 'telemetry', 'events', 'codex', `${sessId}.ndjson`);
      const events = readNdjson(evFile);
      const endEv = events.find((e) => e.kind === 'tool.end');
      assert.equal(endEv?.ok, false, `expected ok=false for ${c.label}`);
    }
  });
});

describe('skill-catalog & run-external multi-host support', () => {
  test('discoverSkillRoots includes .zcode/skills, .dsh/skills, and *_HOME overrides with active availability', () => {
    const home = path.join(tmp, 'cat-home');
    const repo = path.join(tmp, 'cat-repo');
    const codexHome = path.join(tmp, 'custom-codex');
    const zcodeHome = path.join(tmp, 'custom-zcode');
    const dshHome = path.join(tmp, 'custom-dsh');
    fs.mkdirSync(repo, { recursive: true });

    const inactiveRoots = discoverSkillRoots({ root: repo, env: { HOME: home } });
    assert.ok(inactiveRoots.some((r) => r.sourceTier === 'workspace' && r.path.endsWith(path.join('.zcode', 'skills'))));
    assert.ok(inactiveRoots.some((r) => r.sourceTier === 'workspace' && r.path.endsWith(path.join('.dsh', 'skills'))));
    assert.equal(inactiveRoots.find((r) => r.sourceTier === 'zcode-user')?.availability, 'host-available');
    assert.equal(inactiveRoots.find((r) => r.sourceTier === 'dsh-user')?.availability, 'host-available');

    const activeRoots = discoverSkillRoots({
      root: repo,
      env: { HOME: home, CODEX_HOME: codexHome, ZCODE_HOME: zcodeHome, DSH_HOME: dshHome },
    });
    assert.ok(activeRoots.some((r) => r.path === path.resolve(codexHome, 'skills') && r.availability === 'active'));
    assert.ok(activeRoots.some((r) => r.path === path.resolve(zcodeHome, 'skills') && r.availability === 'active'));
    assert.ok(activeRoots.some((r) => r.path === path.resolve(dshHome, 'skills') && r.availability === 'active'));
    assert.equal(activeRoots.find((r) => r.sourceTier === 'zcode-user')?.availability, 'active');
    assert.equal(activeRoots.find((r) => r.sourceTier === 'dsh-user')?.availability, 'active');
  });

  test('runExternal stamps host from ORCHESTRA_KIT_HOST_SCOPE and passes host session env vars', async () => {
    const cwd = path.join(tmp, 'ext-host-cwd');
    const home = path.join(tmp, 'ext-host-home');
    fs.mkdirSync(cwd, { recursive: true });
    const env = {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      ORCHESTRA_KIT_HOME: home,
      ORCHESTRA_KIT_HOST_SCOPE: 'dsh',
      DSH_SESSION_ID: 'dsh-ext-1',
      ANTIGRAVITY_CONVERSATION_ID: '',
    };
    const res = await runExternal({
      name: 'dsh-job',
      cwd,
      timeoutSec: 15,
      command: [process.execPath, '-e', 'console.log("DSH=" + (process.env.DSH_SESSION_ID || ""))'],
      env,
    });
    assert.equal(res.code, 0);
    const logText = fs.readFileSync(res.logFile, 'utf8');
    assert.match(logText, /DSH=dsh-ext-1/);

    const evFile = path.join(home, 'telemetry', 'events', 'dsh', 'dsh-ext-1.ndjson');
    assert.ok(fs.existsSync(evFile), `expected dsh-scoped external telemetry at ${evFile}`);
    const events = readNdjson(evFile);
    assert.equal(events[0].kind, 'bot.start');
    assert.equal(events[0].host, 'dsh');
    assert.equal(events[1].kind, 'bot.end');
    assert.equal(events[1].host, 'dsh');

    const lines = [];
    const code = await runExternalMain(['probe', '--also', 'dsh,zcode'], {
      env: process.env,
      out: (s) => lines.push(s),
      err: () => {},
    });
    assert.equal(code, 0);
    for (const target of ['agy', 'codex', 'zcode', 'dsh', 'opencode', 'claude', 'cursor']) {
      assert.ok(lines.some((l) => l.startsWith(`${target}\t`)), `probe output missing ${target}`);
    }
  });
});
