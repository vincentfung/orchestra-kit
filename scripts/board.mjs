#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Task board for a multi-bot job: cards, owners, file leases, dependencies.
//
//   node scripts/board.mjs init [--goal "text"]
//   node scripts/board.mjs add --title "t" [--role worker] [--tier standard] [--deps T1,T2] [--files a,b/] [--done-when "cmd"]
//   node scripts/board.mjs start <id> [--owner name] [--force]
//   node scripts/board.mjs update <id> [--status s] [--note "t"] [--owner name]
//   node scripts/board.mjs list [--json]
//   node scripts/board.mjs check
//
// Options for every command: --project <dir> (default cwd), --file <path>,
// --no-publish (do not notify the dispatch panel).

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { defaultSession, emitEvent } from '../lib/dispatch-hub/store.mjs';
import { BOARD_STATUSES, sanitizeId } from '../lib/dispatch-hub/schema.mjs';
import { resolveActiveCodexSession } from '../lib/adapters/transcripts/codex.mjs';

export const ACTIVE = new Set(['doing', 'review']);

const VALUE_FLAGS = new Set([
  'goal', 'title', 'role', 'tier', 'deps', 'files', 'done-when',
  'owner', 'status', 'note', 'project', 'file', 'host', 'session',
]);

export function parseArgs(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || (!VALUE_FLAGS.has(key) && next.startsWith('--'))) flags[key] = true;
      else {
        flags[key] = next;
        i += 1;
      }
    } else positional.push(a);
  }
  return { positional, flags };
}

export function boardPath(flags, cwd = process.cwd()) {
  if (typeof flags.file === 'string') return path.resolve(flags.file);
  const root = typeof flags.project === 'string' ? path.resolve(flags.project) : cwd;
  return path.join(root, 'docs', 'agent-team', 'board.json');
}

export function emptyBoard(goal = '') {
  return { version: 1, goal, tasks: [] };
}

export function loadBoard(file) {
  const board = JSON.parse(fs.readFileSync(file, 'utf8'));
  if (!board || !Array.isArray(board.tasks)) throw new Error(`not a board file: ${file}`);
  return board;
}

export function saveBoard(file, board) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(board, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, fs.readFileSync(tmp));
    fs.rmSync(tmp, { force: true });
  }
}

const csv = (v) => (typeof v === 'string' ? v.split(',').map((s) => s.trim()).filter(Boolean) : []);

function normPath(p) {
  let s = String(p).replace(/\\/g, '/').replace(/^\.\//, '');
  if (s.length > 1 && s.endsWith('/')) s = `${s.replace(/\/+$/, '')}/`;
  return s;
}

export function pathsOverlap(a, b) {
  const x = normPath(a);
  const y = normPath(b);
  if (x === y) return true;
  const dx = x.endsWith('/');
  const dy = y.endsWith('/');
  if (dx && y.startsWith(x)) return true;
  if (dy && x.startsWith(y)) return true;
  return false;
}

export function leaseConflicts(board, candidate) {
  const out = [];
  const pool = candidate ? [candidate] : board.tasks.filter((t) => ACTIVE.has(t.status));
  for (const a of pool) {
    for (const b of board.tasks) {
      if (b.id === a.id || !ACTIVE.has(b.status)) continue;
      if (!candidate && b.id < a.id) continue;
      for (const fa of a.files || []) {
        for (const fb of b.files || []) {
          if (pathsOverlap(fa, fb)) out.push({ a: a.id, b: b.id, file: fa === fb ? fa : `${fa} ~ ${fb}` });
        }
      }
    }
  }
  return out;
}

export function findCycles(board) {
  const byId = new Map(board.tasks.map((t) => [t.id, t]));
  const state = new Map();
  const cycles = [];
  const visit = (id, trail) => {
    if (state.get(id) === 2) return;
    if (state.get(id) === 1) {
      cycles.push([...trail.slice(trail.indexOf(id)), id]);
      return;
    }
    state.set(id, 1);
    for (const dep of byId.get(id)?.deps || []) if (byId.has(dep)) visit(dep, [...trail, id]);
    state.set(id, 2);
  };
  for (const t of board.tasks) visit(t.id, []);
  return cycles;
}

function nextId(board) {
  const max = board.tasks.reduce((m, t) => Math.max(m, Number(/^T(\d+)$/.exec(t.id)?.[1] || 0)), 0);
  return `T${max + 1}`;
}

function publish(board, flags, env, cwd = process.cwd()) {
  if (flags['no-publish'] || env.ORCHESTRA_KIT_NO_TELEMETRY === '1') return;
  try {
    const scope = sanitizeId(env?.ORCHESTRA_KIT_HOST_SCOPE || flags?.host || '', '');
    let session = sanitizeId(flags?.session || '', '');
    if (!session || session === 'default') {
      const fromEnv = defaultSession(env);
      session = fromEnv && fromEnv !== 'default' ? fromEnv : '';
    }
    if (!session && scope === 'codex') {
      const projectDir = typeof flags.project === 'string' ? path.resolve(flags.project) : cwd;
      session = resolveActiveCodexSession({ env, projectDir });
    }
    emitEvent(
      {
        kind: 'board.snapshot',
        ...(session ? { session } : {}),
        host: scope || 'board',
        goal: board.goal,
        tasks: board.tasks,
      },
      { env, hostScope: scope },
    );
  } catch {
    // the panel is optional; never fail a board write because of it
  }
}

function formatList(board) {
  if (!board.tasks.length) return '(board is empty)';
  const lines = [];
  if (board.goal) lines.push(`Goal: ${board.goal}`);
  for (const t of board.tasks) {
    const meta = [t.role, t.tier].filter(Boolean).join('/');
    const deps = t.deps?.length ? ` after ${t.deps.join(',')}` : '';
    const owner = t.owner ? ` [${t.owner}]` : '';
    lines.push(`${t.id.padEnd(4)} ${t.status.padEnd(8)} ${meta.padEnd(16)} ${t.title}${deps}${owner}`);
  }
  return lines.join('\n');
}

export function run(argv, { cwd = process.cwd(), env = process.env, out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`) } = {}) {
  const { positional, flags } = parseArgs(argv);
  const cmd = positional[0];
  const file = boardPath(flags, cwd);
  const now = new Date().toISOString();
  const asJson = flags.json === true;
  const fail = (msg, code = 1) => {
    err(`board: ${msg}`);
    return code;
  };

  try {
    if (!cmd || flags.help) {
      out('usage: board.mjs <init|add|start|update|list|check> [options]');
      return cmd ? 0 : 1;
    }
    if (cmd === 'init') {
      if (fs.existsSync(file) && !flags.force) return fail(`board already exists at ${file} (use --force to reset)`);
      const board = emptyBoard(typeof flags.goal === 'string' ? flags.goal : '');
      saveBoard(file, board);
      publish(board, flags, env, cwd);
      out(asJson ? JSON.stringify({ ok: true, file }) : `board created: ${file}`);
      return 0;
    }

    if (!fs.existsSync(file)) return fail(`no board at ${file}; run init first`);
    const board = loadBoard(file);

    if (cmd === 'list') {
      out(asJson ? JSON.stringify(board, null, 2) : formatList(board));
      return 0;
    }
    if (cmd === 'check') {
      const conflicts = leaseConflicts(board);
      const cycles = findCycles(board);
      const ok = !conflicts.length && !cycles.length;
      out(asJson ? JSON.stringify({ ok, conflicts, cycles }) : ok ? 'board ok' : `conflicts: ${JSON.stringify(conflicts)}\ncycles: ${JSON.stringify(cycles)}`);
      return ok ? 0 : 2;
    }
    if (cmd === 'add') {
      if (typeof flags.title !== 'string' || !flags.title.trim()) return fail('add needs --title');
      const deps = csv(flags.deps);
      const unknown = deps.filter((d) => !board.tasks.some((t) => t.id === d));
      if (unknown.length) return fail(`unknown dependency: ${unknown.join(', ')}`);
      const task = {
        id: nextId(board),
        title: flags.title.trim(),
        status: 'todo',
        role: typeof flags.role === 'string' ? flags.role : 'worker',
        tier: typeof flags.tier === 'string' ? flags.tier : 'standard',
        owner: '',
        deps,
        files: csv(flags.files).map(normPath),
        doneWhen: typeof flags['done-when'] === 'string' ? flags['done-when'] : '',
        notes: [],
        createdAt: now,
        updatedAt: now,
      };
      board.tasks.push(task);
      if (findCycles(board).length) return fail('dependency cycle');
      saveBoard(file, board);
      publish(board, flags, env, cwd);
      out(asJson ? JSON.stringify(task) : task.id);
      return 0;
    }
    if (cmd === 'start' || cmd === 'update') {
      const id = positional[1];
      const task = board.tasks.find((t) => t.id === id);
      if (!task) return fail(`unknown card: ${id ?? '(missing id)'}`);
      let status = cmd === 'start' ? 'doing' : task.status;
      if (cmd === 'update' && typeof flags.status === 'string') {
        if (!BOARD_STATUSES.has(flags.status)) return fail(`invalid status: ${flags.status}`);
        status = flags.status;
      }
      if (ACTIVE.has(status) && !ACTIVE.has(task.status)) {
        const waiting = (task.deps || []).filter((d) => board.tasks.find((t) => t.id === d)?.status !== 'done');
        if (waiting.length && !flags.force) return fail(`card ${id} waits for ${waiting.join(', ')} (use --force to override)`, 2);
        const conflicts = leaseConflicts(board, task);
        if (conflicts.length) return fail(`file lease conflict: ${JSON.stringify(conflicts)}`, 2);
      }
      task.status = status;
      if (typeof flags.owner === 'string') task.owner = flags.owner;
      if (typeof flags.note === 'string' && flags.note.trim()) task.notes.push(flags.note.trim());
      task.updatedAt = now;
      saveBoard(file, board);
      publish(board, flags, env, cwd);
      out(asJson ? JSON.stringify(task) : `${task.id} ${task.status}`);
      return 0;
    }
    return fail(`unknown command: ${cmd}`);
  } catch (e) {
    return fail(e.message);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = run(process.argv.slice(2));
}
