import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { decompressZstdFrames, dshSessionsDir, DshStepTranslator, listDshTranscripts, ZstdJsonlTail } from '../lib/adapters/transcripts/dsh.mjs';
import { applyEvent, buildSnapshot, createState } from '../lib/dispatch-hub/reducer.mjs';
import { normalizeEvent } from '../lib/dispatch-hub/schema.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('dsh-adapter-test-');
});

after(() => removeDir(tmp));

describe('DeepSeekHarness (dsh) zstd v4 transcript adapter', () => {
  test('dshSessionsDir and listDshTranscripts discover and sort session.v4.jsonl.zstd files', () => {
    const customEnv = { DSH_HOME: path.join(tmp, 'dsh-home') };
    assert.equal(dshSessionsDir(customEnv), path.join(path.resolve(customEnv.DSH_HOME), 'sessions'));

    const sRoot = path.join(tmp, 'sessions');
    const dirA = path.join(sRoot, '--ws-a--', 'session-11111111-1111-1111-1111-111111111111');
    const dirB = path.join(sRoot, '--ws-b--', 'session-22222222-2222-2222-2222-222222222222');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const fA = path.join(dirA, 'session.v4.jsonl.zstd');
    const fB = path.join(dirB, 'session.v4.jsonl.zstd');
    fs.writeFileSync(fA, zlib.zstdCompressSync(Buffer.from('{"type":"session"}\n')));
    fs.writeFileSync(fB, zlib.zstdCompressSync(Buffer.from('{"type":"session"}\n')));
    fs.utimesSync(fA, new Date(1000), new Date(1000));
    fs.utimesSync(fB, new Date(2000), new Date(2000));

    const listed = listDshTranscripts(sRoot);
    assert.deepEqual(listed.map((x) => x.id), [
      '22222222-2222-2222-2222-222222222222',
      '11111111-1111-1111-1111-111111111111',
    ]);
  });

  test('ZstdJsonlTail and DshStepTranslator decode v4 records incrementally into reducer snapshot', () => {
    const file = path.join(tmp, 'session-demo.jsonl.zstd');
    const records1 = [
      { type: 'session', version: 4, id: 'dsh-demo', createdAt: '2026-12-17T15:00:00Z', cwd: '/repo/demo' },
      { type: 'request/context', time: '2026-12-17T15:00:01Z', data: { provider: 'deepseek', model: 'deepseek-chat' } },
      { type: 'session/title', time: '2026-12-17T15:00:01Z', data: { title: 'Audit Orchestra Repo' } },
      { type: 'turn/start', time: '2026-12-17T15:00:01Z', data: { turn: 1 } },
      { type: 'user/message', time: '2026-12-17T15:00:01Z', data: { role: 'user', content: [{ type: 'text', text: 'Audit repo' }] } },
      { type: 'tool/call', time: '2026-12-17T15:00:02Z', data: { callId: 'tc_1', name: 'read_file', arguments: JSON.stringify({ path: '/repo/.agents/skills/orchestra-kit/SKILL.md' }) } },
      { type: 'tool/result', time: '2026-12-17T15:00:03Z', data: { message: { toolCallId: 'tc_1', isError: false } } },
    ];
    fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(records1.map((r) => JSON.stringify(r)).join('\n') + '\n')));

    const translator = new DshStepTranslator({ sessionId: 'dsh-demo' });
    const state = createState('dsh-demo');
    const tail = new ZstdJsonlTail(file, (rec) => {
      for (const ev of translator.translate(rec)) {
        const norm = normalizeEvent(ev);
        if (norm) applyEvent(state, norm);
      }
    });

    assert.equal(tail.poll(), 7);
    assert.equal(tail.poll(), 0); // unchanged file does not re-emit

    // Append second batch (tool error + usage + turn/end)
    const records2 = [
      ...records1,
      { type: 'tool/call', time: '2026-12-17T15:00:04Z', data: { callId: 'tc_2', name: 'bash', arguments: JSON.stringify({ command: 'npm test' }) } },
      { type: 'tool/result', time: '2026-12-17T15:00:05Z', data: { message: { toolCallId: 'tc_2', isError: true } } },
      { type: 'assistant/message', time: '2026-12-17T15:00:06Z', data: { usage: { inputTokens: 120, cacheReadTokens: 40, outputTokens: 35 }, message: { content: 'Done audit' } } },
      { type: 'turn/end', time: '2026-12-17T15:00:06Z', data: { turn: 1 } },
    ];
    fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(records2.map((r) => JSON.stringify(r)).join('\n') + '\n')));
    assert.equal(tail.poll(), 4);

    const snap = buildSnapshot(state, { now: Date.parse('2026-12-17T15:00:10Z') });
    assert.equal(snap.session.host, 'dsh');
    assert.equal(snap.session.title, 'Audit Orchestra Repo');
    assert.equal(snap.session.model, 'deepseek-chat');
    assert.equal(snap.session.phase, 'idle');
    assert.equal(snap.tools.total, 2);
    assert.equal(snap.tools.errors, 1);
    assert.equal(snap.skills.used[0].skill, 'orchestra-kit');
    assert.equal(snap.usage.input, 120);
    assert.equal(snap.usage.cacheRead, 40);
    assert.equal(snap.usage.output, 35);
  });

  test('clamps negative limit to empty array and recovers incomplete trailing zstd line', () => {
    const sRoot = path.join(tmp, 'sessions-edge');
    const dir = path.join(sRoot, '--ws--', 'session-33333333-3333-3333-3333-333333333333');
    fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'session.v4.jsonl.zstd');
    const partial = '{"type":"session","cwd":"/r"}\n{"type":"turn/st';
    fs.writeFileSync(f, zlib.zstdCompressSync(Buffer.from(partial)));

    assert.deepEqual(listDshTranscripts(sRoot, { limit: -5 }), []);

    const got = [];
    const tail = new ZstdJsonlTail(f, (r) => got.push(r.type));
    assert.equal(tail.poll(), 1);
    assert.deepEqual(got, ['session']);

    // Flush the trailing line with newline; second poll must recover it
    const complete = '{"type":"session","cwd":"/r"}\n{"type":"turn/start","data":{"turn":1}}\n';
    fs.writeFileSync(f, zlib.zstdCompressSync(Buffer.from(complete)));
    assert.equal(tail.poll(), 1);
    assert.deepEqual(got, ['session', 'turn/start']);
  });

  test('prefers assistant/message data.model/message.model and preserves models up to 80 chars', () => {
    const tr = new DshStepTranslator({ sessionId: 'dsh-model-override' });
    const longModel = 'qwen-max-very-long-model-identifier-name-exceeding-sixty-chars-v2';
    assert.ok(longModel.length > 60 && longModel.length <= 80);

    tr.translate({ type: 'request/context', time: '2026-12-29T05:00:00Z', data: { model: 'deepseek-reasoner' } });
    const evs1 = tr.translate({
      type: 'assistant/message',
      time: '2026-12-29T05:00:01Z',
      data: {
        model: 'qwen-max',
        usage: { inputTokens: 100, cacheReadTokens: 0, outputTokens: 20 },
        message: { content: 'ok' },
      },
    });
    const u1 = evs1.find((e) => e.kind === 'usage');
    assert.equal(u1.model, 'qwen-max');

    const evs2 = tr.translate({
      type: 'assistant/message',
      time: '2026-12-29T05:00:02Z',
      data: {
        usage: { inputTokens: 50, cacheReadTokens: 0, outputTokens: 10 },
        message: { model: longModel, content: 'ok2' },
      },
    });
    const norm2 = evs2.map((e) => normalizeEvent(e)).filter(Boolean);
    const u2 = norm2.find((e) => e.kind === 'usage');
    assert.equal(u2.model, longModel);

    // Whitespace data.model must fall back to data.message.model
    const evs3 = tr.translate({
      type: 'assistant/message',
      time: '2026-12-29T05:00:03Z',
      data: {
        model: '   ',
        usage: { inputTokens: 10, cacheReadTokens: 0, outputTokens: 5 },
        message: { model: 'qwen-turbo', content: 'ok3' },
      },
    });
    assert.equal(evs3.find((e) => e.kind === 'usage').model, 'qwen-turbo');
  });

  test('decompressZstdFrames and ZstdJsonlTail handle multi-frame concat, skippable frames, and truncated tail salvage/recovery', () => {
    const line1 = JSON.stringify({ type: 'session', id: 'mf-1', cwd: '/repo' }) + '\n';
    const line2 = JSON.stringify({ type: 'turn/start', data: { turn: 1 } }) + '\n';
    const line3 = JSON.stringify({ type: 'turn/end', data: { turn: 1 } }) + '\n';
    const f1 = zlib.zstdCompressSync(Buffer.from(line1));
    const f2 = zlib.zstdCompressSync(Buffer.from(line2));
    const f3 = zlib.zstdCompressSync(Buffer.from(line3));

    // RFC 8878 skippable frame with 4-byte payload
    const skip = Buffer.alloc(12);
    skip.writeUInt32LE(0x184D2A50, 0);
    skip.writeUInt32LE(4, 4);
    skip.write('TEST', 8, 'ascii');

    const decFull = decompressZstdFrames(Buffer.concat([f1, skip, f2]));
    assert.equal(decFull.complete, true);
    assert.equal(decFull.buffer.toString('utf8'), line1 + line2);

    // Truncated trailing frame salvages f1 and f2, marks complete: false
    const trunc = Buffer.concat([f1, skip, f2, f3.subarray(0, f3.length - 4)]);
    const decTrunc = decompressZstdFrames(trunc);
    assert.equal(decTrunc.complete, false);
    assert.equal(decTrunc.buffer.toString('utf8'), line1 + line2);

    // ZstdJsonlTail must emit salvaged frames immediately without locking mtime/size, then recover f3 once complete
    const file = path.join(tmp, 'multiframe.jsonl.zstd');
    fs.writeFileSync(file, trunc);
    const fixedTime = new Date(Date.now() - 5000);
    fs.utimesSync(file, fixedTime, fixedTime);

    const got = [];
    const tail = new ZstdJsonlTail(file, (rec) => got.push(rec.type));
    assert.equal(tail.poll(), 2);
    assert.deepEqual(got, ['session', 'turn/start']);
    assert.equal(tail.lastSize, -1, 'incomplete read must not cache lastSize');

    // Overwrite with full file keeping exact same mtime/size scenario isn't possible if size grows, so keep fresh complete buffer
    fs.writeFileSync(file, Buffer.concat([f1, skip, f2, f3]));
    assert.equal(tail.poll(), 1);
    assert.deepEqual(got, ['session', 'turn/start', 'turn/end']);
    assert.notEqual(tail.lastSize, -1, 'complete read must cache lastSize');
    assert.equal(tail.poll(), 0);
  });
});
