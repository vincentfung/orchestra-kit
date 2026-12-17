import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';
import {
  initMemoryStore,
  getMemoryStatus,
  saveMemory,
  searchMemory,
  sliceMemoryForBrief,
  proposeMemory,
  rebuildIndex,
  listInboxForConsolidation,
  archiveInboxFile,
  main as memoryMain,
} from '../skills/team-memory/scripts/team-memory.mjs';
import { buildSessionStartOutput } from '../skills/team-memory/scripts/hook-session-start.mjs';
import { runStopCapture } from '../skills/team-memory/scripts/hook-stop-capture.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('team-memory-test-');
});

after(() => removeDir(tmp));

describe('team-memory: universal shared memory & hooks', () => {
  test('init is non-destructive and save/search/slice/rebuild work end to end', () => {
    const store = path.join(tmp, 'mem1');
    const state = path.join(tmp, 'state1');
    const env = { HOME: tmp, SHARED_MEMORY_DIR: store, ORCHESTRA_KIT_HOME: state, ORCHESTRA_KIT_NO_AUTO_PROMOTE: '1' };

    const init1 = initMemoryStore(store);
    assert.equal(init1.ok, true);
    assert.ok(fs.existsSync(path.join(store, 'MEMORY.md')));

    // Save curated records from different agents / team roles
    const s1 = saveMemory(store, {
      type: 'user',
      slug: 'doc-version-format',
      title: 'Document Version Format',
      description: 'When creating formal proposals or architecture docs',
      body: 'Use YYYY-MM-DD_Vx.x version format in formal deliverables.',
      agent: 'antigravity',
      role: 'director',
    });
    assert.equal(s1.ok, true);

    saveMemory(store, {
      type: 'feedback',
      slug: 'no-silent-install',
      title: 'Confirm Before Global Installs',
      description: 'When installing packages or tools globally',
      body: 'Why: avoids unexpected environment drift. How: ask user first.',
      agent: 'claude',
      role: 'reviewer',
    });

    // Re-running init must NOT overwrite MEMORY.md
    const init2 = initMemoryStore(store);
    assert.deepEqual(init2.created, []);
    const indexText = fs.readFileSync(path.join(store, 'MEMORY.md'), 'utf8');
    assert.match(indexText, /Document Version Format/);
    assert.match(indexText, /Confirm Before Global Installs/);

    // Secret guard refuses tokens
    assert.throws(() => saveMemory(store, {
      type: 'reference',
      slug: 'bad-secret',
      title: 'Leak',
      description: 'Should fail',
      body: 'key is sk-' + 'abcdefghijklmnopqrstuvwxyz123456',
    }), /Refusing to store potential secret/);

    // CLI exit code 3 on secret
    assert.equal(memoryMain([
      'save', '--dir', store, '--type', 'reference', '--slug', 'bad-cli',
      '--title', 'Bad', '--desc', 'Bad', '--body', 'AIza' + 'SyDummySecretValue1234567890123456',
    ], env), 3);

    // Search & slice exclude inbox and archive by default
    proposeMemory(store, {
      agent: 'codex',
      role: 'l4-worker',
      task: 'T2',
      note: 'Observed build script issue with token sk-' + 'abcdefghijklmnopqrstuvwxyz123456',
    });
    const hits = searchMemory(store, { query: 'Document Version Format' });
    assert.equal(hits.length, 1);
    assert.equal(hits[0].relPath, 'user/user_doc-version-format.md');

    const slice = sliceMemoryForBrief(store, { task: 'Write formal architecture doc', maxBytes: 1500 });
    assert.ok(slice.count >= 1);
    assert.match(slice.markdown, /Historical evidence/);
    assert.match(slice.markdown, /Document Version Format/);

    // Propose redacted the secret and wrote to inbox
    const inboxList = listInboxForConsolidation(store);
    assert.equal(inboxList.count, 1);
    const inboxRaw = fs.readFileSync(inboxList.files[0].path, 'utf8');
    assert.match(inboxRaw, /\[REDACTED_SECRET\]/);
    assert.match(inboxRaw, /agent=codex \| role=l4-worker \| task=T2/);

    // Archive inbox moves without deleting
    const arch = archiveInboxFile(store, inboxList.files[0].relPath);
    assert.ok(fs.existsSync(arch.to));
    assert.equal(listInboxForConsolidation(store).count, 0);

    const status = getMemoryStatus(store, env);
    assert.equal(status.curatedTotal, 2);
    assert.equal(status.archive.files, 1);

    // Rebuild index is idempotent
    const rebuilt = rebuildIndex(store);
    assert.equal(rebuilt.counts.user, 1);
    assert.equal(rebuilt.counts.feedback, 1);
  });

  test('SessionStart and Stop hooks obey config toggles, produce strict protojson, and fail open', () => {
    const store = path.join(tmp, 'mem-hooks');
    const state = path.join(tmp, 'state-hooks');
    const env = { HOME: tmp, SHARED_MEMORY_DIR: store, ORCHESTRA_KIT_HOME: state, ORCHESTRA_KIT_NO_AUTO_PROMOTE: '1' };

    // Default-enabled SessionStart auto-inits and emits injectSteps
    const out1 = buildSessionStartOutput(JSON.stringify({ conversationId: 'conv-abc' }), env);
    assert.ok(Array.isArray(out1.injectSteps));
    assert.ok(typeof out1.injectSteps[0]?.systemMessage?.systemMessage === 'string');
    assert.ok(fs.existsSync(path.join(store, 'MEMORY.md')));

    // Disable SessionStart via hooks-config CLI & verify autoPromote defaults
    assert.equal(memoryMain(['hooks-config', '--session-start', 'off', '--auto-promote-mode', 'hybrid', '--json'], env), 0);
    assert.deepEqual(buildSessionStartOutput(JSON.stringify({ conversationId: 'conv-abc' }), env), {});

    // Malformed stdin fails open
    assert.deepEqual(buildSessionStartOutput('{bad json', env), {});
    assert.deepEqual(runStopCapture('{bad json', env), {});

    // Stop capture records redacted note when toolCalls >= minToolSteps
    const txPath = path.join(tmp, 'tx.jsonl');
    fs.writeFileSync(txPath, [
      JSON.stringify({ type: 'PLANNER_RESPONSE', tool_calls: [{ name: 'read_file' }, { name: 'edit_file' }], content: 'Updated plugin config.' }),
    ].join('\n'), 'utf8');

    const stopOut = runStopCapture(JSON.stringify({
      conversationId: 'conv-stop-1234',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      transcriptPath: txPath,
      lastUserInput: 'Upgrade plugin hooks',
      cwd: path.join(tmp, 'demo-project'),
    }), env);
    assert.deepEqual(stopOut, {});
    const inbox = listInboxForConsolidation(store);
    assert.equal(inbox.count, 1);
    assert.match(fs.readFileSync(inbox.files[0].path, 'utf8'), /demo-project/);
  });
});
