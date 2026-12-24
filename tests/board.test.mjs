import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  boardPath,
  findCycles,
  leaseConflicts,
  loadBoard,
  pathsOverlap,
  run as runBoard,
} from '../scripts/board.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('board-test-');
});

after(() => removeDir(tmp));

function execBoard(args, { cwd, env = {} } = {}) {
  const stdout = [];
  const stderr = [];
  const code = runBoard(args, {
    cwd,
    env: { ...process.env, ANTIGRAVITY_CONVERSATION_ID: '', ORCHESTRA_KIT_HOME: path.join(cwd, '.st-home'), ...env },
    out: (s) => stdout.push(s),
    err: (s) => stderr.push(s),
  });
  return { code, stdout: stdout.join('\n'), stderr: stderr.join('\n') };
}

describe('board path leases and cycles', () => {
  test('pathsOverlap handles exact files and directory prefixes', () => {
    assert.equal(pathsOverlap('src/a.mjs', 'src/a.mjs'), true);
    assert.equal(pathsOverlap('./src/a.mjs', 'src\\a.mjs'), true);
    assert.equal(pathsOverlap('src/', 'src/sub/b.mjs'), true);
    assert.equal(pathsOverlap('src/sub/b.mjs', 'src/'), true);
    assert.equal(pathsOverlap('src/', 'src2/a.mjs'), false);
    assert.equal(pathsOverlap('src/a.mjs', 'src/b.mjs'), false);
  });

  test('findCycles detects dependency loops', () => {
    const cycles = findCycles({
      tasks: [
        { id: 'T1', deps: ['T2'] },
        { id: 'T2', deps: ['T1'] },
      ],
    });
    assert.ok(cycles.length > 0);
    assert.equal(findCycles({ tasks: [{ id: 'T1', deps: [] }, { id: 'T2', deps: ['T1'] }] }).length, 0);
  });
});

describe('board CLI lifecycle', () => {
  test('init, add, start, lease conflict check, dependencies, update, and telemetry emission', () => {
    const proj = path.join(tmp, 'proj-1');
    fs.mkdirSync(proj, { recursive: true });
    const env = { ORCHESTRA_KIT_SESSION: 'board-sess-1', ORCHESTRA_KIT_HOME: path.join(tmp, 'home-1') };

    const rInit = execBoard(['init', '--goal', 'Ship v1', '--json'], { cwd: proj, env });
    assert.equal(rInit.code, 0, rInit.stderr);
    assert.ok(fs.existsSync(boardPath({}, proj)));
    // Second init without --force refuses
    assert.equal(execBoard(['init'], { cwd: proj, env }).code, 1);

    const a1 = execBoard(['add', '--title', 'Build hub', '--role', 'worker', '--tier', 'standard', '--files', 'lib/hub/', '--done-when', 'npm test', '--json'], { cwd: proj, env });
    assert.equal(a1.code, 0);
    assert.equal(JSON.parse(a1.stdout).id, 'T1');

    const a2 = execBoard(['add', '--title', 'Extend hub', '--files', 'lib/hub/server.mjs', '--deps', 'T1'], { cwd: proj, env });
    assert.equal(a2.code, 0);
    assert.equal(a2.stdout.trim(), 'T2');

    // Unknown dep rejected
    assert.equal(execBoard(['add', '--title', 'Bad dep', '--deps', 'T99'], { cwd: proj, env }).code, 1);

    // Start T1 cleanly
    assert.equal(execBoard(['start', 'T1', '--owner', 'worker-a'], { cwd: proj, env }).code, 0);

    // T2 waits on T1 (blocked even before lease check unless --force)
    const s2Blocked = execBoard(['start', 'T2'], { cwd: proj, env });
    assert.equal(s2Blocked.code, 2);
    assert.match(s2Blocked.stderr, /waits for T1/);

    // With --force dep override, overlapping lease lib/hub/ vs lib/hub/server.mjs still blocks
    const s2Lease = execBoard(['start', 'T2', '--force'], { cwd: proj, env });
    assert.equal(s2Lease.code, 2);
    assert.match(s2Lease.stderr, /file lease conflict/);

    // Complete T1, then T2 starts cleanly
    assert.equal(execBoard(['update', 'T1', '--status', 'done', '--note', 'hub ready'], { cwd: proj, env }).code, 0);
    assert.equal(execBoard(['start', 'T2', '--owner', 'worker-b'], { cwd: proj, env }).code, 0);
    assert.equal(execBoard(['check', '--json'], { cwd: proj, env }).code, 0);

    // List output
    const listText = execBoard(['list'], { cwd: proj, env });
    assert.equal(listText.code, 0);
    assert.match(listText.stdout, /Goal: Ship v1/);
    assert.match(listText.stdout, /T1\s+done/);
    assert.match(listText.stdout, /T2\s+doing/);

    // Telemetry event file emitted
    const evFile = path.join(env.ORCHESTRA_KIT_HOME, 'telemetry', 'events', 'board-sess-1.ndjson');
    assert.ok(fs.existsSync(evFile));
    const lines = fs.readFileSync(evFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.length >= 4);
    assert.equal(lines.at(-1).kind, 'board.snapshot');
    assert.equal(lines.at(-1).tasks.length, 2);
    assert.equal(leaseConflicts(loadBoard(boardPath({}, proj))).length, 0);

    // Value flags accept values starting with -- without misparsing
    const dashAdd = execBoard(['add', '--title', '--check flag handling', '--note', '--preserve'], { cwd: proj, env });
    assert.equal(dashAdd.code, 0);
    assert.equal(loadBoard(boardPath({}, proj)).tasks.at(-1).title, '--check flag handling');

    // Subtask lifecycle: add --subtasks, subtask --add, subtask --id --status
    const subAdd = execBoard(['add', '--title', 'T4 Software scan', '--subtasks', 'Enumerate dirs|Check registry', '--json'], { cwd: proj, env });
    assert.equal(subAdd.code, 0);
    const subTask = JSON.parse(subAdd.stdout);
    assert.equal(subTask.subtasks.length, 2);
    assert.equal(subTask.subtasks[0].id, 'S1');
    assert.equal(subTask.subtasks[1].title, 'Check registry');

    assert.equal(execBoard(['subtask', subTask.id, '--add', 'Estimate free space', '--status', 'doing'], { cwd: proj, env }).code, 0);
    assert.equal(execBoard(['subtask', subTask.id, '--id', 'S1', '--status', 'done'], { cwd: proj, env }).code, 0);
    const updatedBoard = loadBoard(boardPath({}, proj));
    const t4 = updatedBoard.tasks.find((t) => t.id === subTask.id);
    assert.equal(t4.subtasks.length, 3);
    assert.equal(t4.subtasks[0].status, 'done');
    assert.equal(t4.subtasks[2].status, 'doing');

    const evLines = fs.readFileSync(evFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const lastEv = evLines.at(-1);
    assert.equal(lastEv.kind, 'board.snapshot');
    assert.equal(lastEv.tasks.find((t) => t.id === subTask.id).subtasks.length, 3);
  });
});
