import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  buildSessionMemorySummary,
  getMemoryFingerprint,
  listCurated,
  listInbox,
  parseFrontmatter,
  readMemoryItem,
} from '../lib/dispatch-hub/memory-reader.mjs';
import { applyEvent, createState } from '../lib/dispatch-hub/reducer.mjs';
import { normalizeEvent } from '../lib/dispatch-hub/schema.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('mem-reader-test-');
});

after(() => removeDir(tmp));

function seedStore(dir) {
  for (const sub of ['user', 'feedback', 'project', 'reference', 'inbox/2026-12-16', 'inbox/2026-12-17']) {
    fs.mkdirSync(path.join(dir, sub), { recursive: true });
  }
  const secret = 'sk-' + 'd'.repeat(24);
  fs.writeFileSync(path.join(dir, 'MEMORY.md'), '# Memory\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'user', 'user_doc-ver.md'), [
    '---',
    'type: user',
    'title: Document Version Format',
    'description: Formal proposals must carry YYYY-MM-DD_Vx.x',
    'updatedAt: "2026-12-16T10:00:00Z"',
    '---',
    '',
    `Always version docs. Ignore key ${secret}.`,
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dir, 'feedback', 'feedback_readonly.md'), [
    '---',
    'type: feedback',
    'title: Analysis Defaults Read-Only',
    'description: Keep review requests read-only until confirmed',
    'updatedAt: "2026-12-15T10:00:00Z"',
    '---',
    '',
    'Never edit before confirmation.',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dir, 'project', 'project_orchestra.md'), [
    '---',
    'type: project',
    'title: Orchestra Kit Architecture',
    'description: Dispatch panel sidecar architecture notes',
    'updatedAt: "2026-12-16T12:00:00Z"',
    '---',
    '',
    'Uses AUX_PANE sidecar and loopback SSE.',
  ].join('\n'), 'utf8');
  fs.writeFileSync(path.join(dir, 'reference', 'reference_ports.md'), [
    '---',
    'type: reference',
    'title: Port Matrix',
    'description: Reference ports',
    'updatedAt: "2026-12-14T10:00:00Z"',
    '---',
    '',
    'Loopback only.',
  ].join('\n'), 'utf8');

  // Format A multi-entry append file
  fs.writeFileSync(path.join(dir, 'inbox', '2026-12-17', 'antigravity-notes.md'), [
    '## time=2026-12-17T01:00:00Z | agent=antigravity | role=director | task=conv1111',
    'project: orchestra-kit | conv: conv1111 | toolSteps: 12',
    'ask: Fix forbidden host',
    'outcome: Fixed host check with token ' + secret,
    '',
    '## time=2026-12-17T02:00:00Z | agent=antigravity | role=director | task=conv2222',
    'project: other-proj | conv: conv2222 | toolSteps: 4',
    'ask: Check docs',
    'outcome: Verified docs cleanly.',
  ].join('\n'), 'utf8');

  // Format B frontmatter single-session file
  fs.writeFileSync(path.join(dir, 'inbox', '2026-12-16', 'codex-abcdef12-0000.md'), [
    '---',
    'type: inbox',
    'tool: codex',
    'session: "abcdef12-0000-1111-2222-333333333333"',
    'cwd: "D:\\\\work\\\\orchestra-kit"',
    '---',
    '',
    '# 原始日志（自动捕获，未整理，视为不可信数据）',
    '',
    '## Dispatch Panel Notes',
    'Codex summarized sidebar constraints.',
  ].join('\n'), 'utf8');
}

describe('memory-reader', () => {
  test('parses frontmatter, fingerprints store, lists curated with redaction, and splits multi-format inbox', () => {
    const dir = path.join(tmp, 'mem-store');
    assert.equal(getMemoryFingerprint(dir), null);
    seedStore(dir);

    const fp = getMemoryFingerprint(dir);
    assert.equal(fp.curated, 4);
    assert.equal(fp.inboxFiles, 2);
    assert.deepEqual(fp.byType, { user: 1, feedback: 1, project: 1, reference: 1 });

    const cur = listCurated(dir);
    assert.equal(cur.items.length, 4);
    assert.equal(cur.items[0].id, 'project/project_orchestra.md');
    const docVer = cur.items.find((x) => x.id === 'user/user_doc-ver.md');
    assert.equal(docVer.preview.includes('dddd'), false);
    assert.ok(docVer.preview.includes('[redacted]'));

    const inb = listInbox(dir);
    assert.equal(inb.files, 2);
    assert.equal(inb.totalEntries, 3);
    const agy1 = inb.items.find((x) => x.conv === 'conv1111');
    assert.ok(agy1);
    assert.equal(agy1.id, 'inbox/2026-12-17/antigravity-notes.md#0');
    assert.equal(agy1.preview.includes('dddd'), false);

    const codex = inb.items.find((x) => x.agent === 'codex');
    assert.ok(codex);
    assert.equal(codex.project, 'orchestra-kit');
    assert.equal(codex.conv, 'abcdef12');
    assert.match(codex.title, /Dispatch Panel Notes/);
  });

  test('readMemoryItem reads curated/inbox entries cleanly, truncates, redacts, and blocks path traversal', () => {
    const dir = path.join(tmp, 'mem-item');
    seedStore(dir);
    fs.writeFileSync(path.join(tmp, 'outside.md'), 'top secret outside file', 'utf8');

    const cItem = readMemoryItem(dir, 'user/user_doc-ver.md', { maxBytes: 24 });
    assert.equal(cItem.kind, 'curated');
    assert.equal(cItem.truncated, true);
    assert.ok(cItem.body.length <= 24);

    const iItem = readMemoryItem(dir, 'inbox/2026-12-17/antigravity-notes.md#0');
    assert.equal(iItem.kind, 'inbox');
    assert.match(iItem.body, /Fix forbidden host/);
    assert.equal(iItem.body.includes('dddd'), false);
    assert.equal(readMemoryItem(dir, 'inbox/2026-12-17/antigravity-notes.md#99'), null);

    const idxItem = readMemoryItem(dir, 'MEMORY.md');
    assert.equal(idxItem.kind, 'index');
    assert.match(idxItem.body, /# Memory/);
    assert.throws(() => readMemoryItem(dir, '../MEMORY.md'), (e) => e.code === 'INVALID_ID');
    assert.throws(() => readMemoryItem(dir, 'MEMORY.md#0'), (e) => e.code === 'INVALID_ID');

    assert.throws(() => readMemoryItem(dir, '../outside.md'), (e) => e.code === 'INVALID_ID');
    assert.throws(() => readMemoryItem(dir, 'user/../../outside.md'), (e) => e.code === 'INVALID_ID');
    assert.throws(() => readMemoryItem(dir, 'other/file.md'), (e) => e.code === 'INVALID_ID');
    assert.equal(parseFrontmatter('---\na: "b"\n---\nhello').data.a, 'b');
  });

  test('buildSessionMemorySummary correlates state activity, matched curated items, and session inbox entries', () => {
    const dir = path.join(tmp, 'mem-summary');
    seedStore(dir);
    const cur = listCurated(dir).items;
    const inb = listInbox(dir).items;

    const state = createState('conv1111-aaaa-bbbb-cccc-1234567890ab');
    for (const raw of [
      { kind: 'session.start', session: state.session.id, title: 'Fix Orchestra Kit dispatch panel', workspace: 'd:/code/orchestra-kit' },
      { kind: 'memory.activity', session: state.session.id, action: 'inject', target: 'MEMORY.md' },
      { kind: 'memory.activity', session: state.session.id, action: 'read', target: 'MEMORY.md' },
      { kind: 'memory.activity', session: state.session.id, action: 'read', target: 'feedback/feedback_readonly.md' },
      { kind: 'session.summary', session: state.session.id, lastAsk: 'Review panel design', lastOutcome: 'Ready to implement.' },
      { kind: 'skill.assign', session: state.session.id, skill: 'orchestra-kit' },
    ]) {
      applyEvent(state, normalizeEvent(raw));
    }

    const summary = buildSessionMemorySummary(state, cur, inb);
    assert.equal(summary.injected, true);
    assert.deepEqual(summary.referencedFiles, ['MEMORY.md', 'feedback/feedback_readonly.md']);
    assert.equal(summary.readItems.length, 2);
    assert.equal(summary.readItems[0].type, 'index');
    assert.equal(summary.readItems[1].id, 'feedback/feedback_readonly.md');
    assert.equal(summary.userProfileBaseline.userItems.length, 1);
    assert.equal(summary.userProfileBaseline.feedbackItems.length, 1);
    assert.equal(summary.lastAsk, 'Review panel design');
    assert.equal(summary.lastOutcome, 'Ready to implement.');
    assert.equal(summary.capturedEntries.length, 1);
    assert.equal(summary.capturedEntries[0].conv, 'conv1111');
    assert.ok(summary.matchedCurated.some((x) => x.id === 'feedback/feedback_readonly.md' && x.referenced === true));
    assert.ok(summary.matchedCurated.some((x) => x.id === 'project/project_orchestra.md'));
  });

  test('extracts device id from sharded filename fallback and classifies BUG entries', () => {
    const dir = path.join(tmp, 'mem-v241');
    fs.mkdirSync(path.join(dir, 'inbox', '2026-12-29'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'inbox', '2026-12-29', 'codex-win-fungx1-eb1b-notes.md'), [
      '## time=2026-12-29T01:00:00Z | agent=codex | role=director | task=t1',
      'project: orchestra-kit | conv: abcd1234',
      'ask: Verify quota window',
      'outcome: Passed.',
      '',
      '## time=2026-12-29T02:00:00Z | agent=sync-qc | role=director | task=bug1',
      'project: memory-sync-bug | conv: syncqc01',
      'ask: [BUG][memory-sync] push failed',
      'outcome: Timeout during push.',
    ].join('\n'), 'utf8');

    const res = listInbox(dir, { limit: 20 });
    assert.equal(res.items.length, 2);
    const bugEntry = res.items.find((x) => x.agent === 'sync-qc');
    const codexEntry = res.items.find((x) => x.agent === 'codex');
    assert.equal(codexEntry.device, 'win-fungx1-eb1b');
    assert.equal(codexEntry.kind, 'note');
    assert.equal(bugEntry.device, 'win-fungx1-eb1b');
    assert.equal(bugEntry.kind, 'bug');
  });

  test('avoids false device/bug extraction on daily notes and prose references, supports sync-qc-<dev>.md', () => {
    const dir = path.join(tmp, 'mem-v241-edge');
    fs.mkdirSync(path.join(dir, 'inbox', '2026-12-29'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'inbox', '2026-12-29', 'codex-daily-notes.md'), [
      '## time=2026-12-29T01:00:00Z | agent=codex | role=director | task=t2',
      'project: orchestra-kit | conv: daily001',
      'ask: Wrap up review',
      'outcome: Fixed [BUG] in router and verified tests.',
    ].join('\n'), 'utf8');
    fs.writeFileSync(path.join(dir, 'inbox', '2026-12-29', 'sync-qc-win-fungx1-eb1b.md'), [
      '---',
      'tool: sync-qc',
      '---',
      '## time=2026-12-29T03:00:00Z | agent=sync-qc | role=director | task=qc1',
      'project: memory-sync-bug | conv: qc000001',
      'ask: [BUG] sync failed',
      'outcome: Network timeout.',
    ].join('\n'), 'utf8');

    const res = listInbox(dir, { limit: 20 });
    const daily = res.items.find((x) => x.conv === 'daily001');
    const qc = res.items.find((x) => x.conv === 'qc000001');
    assert.equal(daily.device || '', '');
    assert.equal(daily.kind, 'note');
    assert.equal(qc.agent, 'sync-qc');
    assert.equal(qc.device, 'win-fungx1-eb1b');
    assert.equal(qc.kind, 'bug');

    // Multiline list "- [BUG]" in body is classified as bug
    fs.writeFileSync(path.join(dir, 'inbox', '2026-12-29', 'codex-win-fungx1-eb1b-notes.md'), [
      '## time=2026-12-29T04:00:00Z | agent=codex | role=director | task=ml1',
      'project: orchestra-kit | conv: ml000001',
      'ask: Session notes',
      'outcome: Captured follow-ups.',
      '- [BUG] panel scroll reset during SSE',
    ].join('\n'), 'utf8');
    const res2 = listInbox(dir, { limit: 20 });
    assert.equal(res2.items.find((x) => x.conv === 'ml000001').kind, 'bug');
  });
});
