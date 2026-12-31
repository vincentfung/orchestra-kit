#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Run another vendor's CLI agent as a bounded, logged job.
//
//   node scripts/run-external.mjs probe [--also name]
//   node scripts/run-external.mjs run --name label [--cwd dir] [--prompt-file f]
//        [--timeout seconds] [--env NAME]... -- <program> [args...]
//
// The prompt file is written to the program's stdin. Output is logged to
// <cwd>/docs/agent-team/runs/<label>.log and the job is reported to the
// dispatch panel as an external bot.

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { emitEvent } from '../lib/dispatch-hub/store.mjs';
import { redact, sanitizeId } from '../lib/dispatch-hub/schema.mjs';

const PASS_ENV = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC', 'HOME', 'USERPROFILE', 'APPDATA',
  'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL', 'TERM', 'SHELL',
];
const HOST_SCOPE_ENV = new Set(['ANTIGRAVITY_CONVERSATION_ID', 'CODEX_THREAD_ID', 'ZCODE_SESSION_ID', 'DSH_SESSION_ID']);
const DEFAULT_PROBE_TARGETS = ['agy', 'codex', 'zcode', 'dsh', 'opencode', 'claude', 'cursor'];
const LOG_CAP = 5 * 1024 * 1024;
const TAIL_CHARS = 4000;

export function resolveCommand(name, env = process.env) {
  const pathext = String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean);
  const exts = process.platform === 'win32'
    ? (path.extname(name) ? [''] : [...pathext, ''])
    : [''];
  const hasSep = /[\\/]/.test(name);
  const dirs = hasSep ? [''] : String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = hasSep ? name + ext : path.join(dir, name + ext);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // keep looking
      }
    }
  }
  return null;
}

function buildSpawn(program, args, env) {
  const resolved = resolveCommand(program, env);
  if (!resolved) return null;
  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(resolved)) {
    for (const a of [resolved, ...args]) {
      if (/["\r\n%]/.test(a)) throw new Error(`argument not allowed for a .cmd shim: ${a}`);
    }
    const line = [resolved, ...args].map((a) => `"${a}"`).join(' ');
    return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true, windowsHide: true } };
  }
  return { file: resolved, args, options: {} };
}

function killTree(child) {
  if (!child?.pid) return;
  try {
    if (process.platform === 'win32') {
      spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      process.kill(-child.pid, 'SIGKILL');
    }
  } catch {
    try {
      child.kill('SIGKILL');
    } catch {
      // already gone
    }
  }
}

export function probe(names, env = process.env) {
  return names.map((name) => {
    const found = resolveCommand(name, env);
    if (!found) return { name, found: false };
    let version = '';
    try {
      const sp = buildSpawn(name, ['--version'], env);
      const r = spawnSync(sp.file, sp.args, { encoding: 'utf8', timeout: 8000, env, windowsHide: true, ...sp.options });
      version = String(r.stdout || r.stderr || '').trim().split(/\r?\n/)[0].slice(0, 120);
    } catch {
      version = '';
    }
    return { name, found: true, path: found, version };
  });
}

export async function runExternal({ name, cwd = process.cwd(), promptFile, timeoutSec = 900, passEnv = [], command, env = process.env }) {
  if (!Array.isArray(command) || !command.length) throw new Error('no command given (put it after --)');
  const label = sanitizeId(name, '');
  if (!label) throw new Error('--name must match [A-Za-z0-9._-] (max 80)');
  const prompt = promptFile ? fs.readFileSync(promptFile, 'utf8') : '';

  const childEnv = {};
  for (const k of PASS_ENV) if (env[k] !== undefined) childEnv[k] = env[k];
  for (const k of Object.keys(env)) if (k.startsWith('ORCHESTRA_KIT_') || HOST_SCOPE_ENV.has(k)) childEnv[k] = env[k];
  for (const k of passEnv) if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(k) && env[k] !== undefined) childEnv[k] = env[k];

  const logDir = path.join(cwd, 'docs', 'agent-team', 'runs');
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, `${label}.log`);
  const started = Date.now();
  let logged = 0;
  const log = (text) => {
    if (logged > LOG_CAP) return;
    logged += text.length;
    fs.appendFileSync(logFile, text, 'utf8');
  };
  fs.writeFileSync(logFile, `# ${label}\nstarted: ${new Date(started).toISOString()}\ncommand: ${redact(command.join(' '))}\ncwd: ${cwd}\n---\n`, 'utf8');

  const host = sanitizeId(String(env.ORCHESTRA_KIT_HOST_SCOPE || '').toLowerCase(), '') || 'antigravity';
  const botId = `ext-${label}`.slice(0, 80);
  const firstLine = prompt.split(/\r?\n/).find((l) => l.trim()) || '';
  emitEvent({ kind: 'bot.start', host, id: botId, role: label, type: command[0], external: true, task: firstLine }, { env, hostScope: host });

  const finish = (code, extra = '') => {
    const ms = Date.now() - started;
    log(`\n---\nexit: ${code}${extra}\nduration: ${ms}ms\n`);
    emitEvent({ kind: 'bot.end', host, id: botId, ok: code === 0, note: extra.trim() || `exit ${code}` }, { env, hostScope: host });
    return { code, ms, logFile };
  };

  let spec;
  try {
    spec = buildSpawn(command[0], command.slice(1), childEnv);
  } catch (e) {
    return { ...finish(127, ` ${e.message}`), tail: e.message };
  }
  if (!spec) return { ...finish(127, ' program not found'), tail: `program not found: ${command[0]}` };

  return new Promise((resolve) => {
    let tail = '';
    let timedOut = false;
    const child = spawn(spec.file, spec.args, {
      cwd,
      env: childEnv,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...spec.options,
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child);
    }, Math.max(1, timeoutSec) * 1000);
    const onData = (buf) => {
      const text = redact(buf.toString('utf8'));
      log(text);
      tail = (tail + text).slice(-TAIL_CHARS);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ ...finish(127, ` ${e.message}`), tail: e.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) resolve({ ...finish(124, ` timeout after ${timeoutSec}s`), tail });
      else resolve({ ...finish(code ?? 1), tail });
    });
  });
}

function parse(argv) {
  const sep = argv.indexOf('--');
  const head = sep === -1 ? argv : argv.slice(0, sep);
  const command = sep === -1 ? [] : argv.slice(sep + 1);
  const flags = { env: [], also: [] };
  const positional = [];
  for (let i = 0; i < head.length; i += 1) {
    const a = head[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = head[i + 1];
      if (key === 'env' || key === 'also') {
        if (val !== undefined && !val.startsWith('--')) {
          flags[key].push(val);
          i += 1;
        }
      } else if (val === undefined || val.startsWith('--')) flags[key] = true;
      else {
        flags[key] = val;
        i += 1;
      }
    } else positional.push(a);
  }
  return { positional, flags, command };
}

export async function main(argv, { env = process.env, out = (s) => process.stdout.write(`${s}\n`), err = (s) => process.stderr.write(`${s}\n`) } = {}) {
  const { positional, flags, command } = parse(argv);
  const sub = positional[0];
  if (sub === 'probe') {
    const extras = flags.also.flatMap((v) => String(v || '').split(',')).map((s) => s.trim()).filter(Boolean);
    const targets = [...new Set([...DEFAULT_PROBE_TARGETS, ...extras])];
    const rows = probe(targets, env);
    for (const r of rows) out(r.found ? `${r.name}\tfound\t${r.version || '(no version output)'}\t${r.path}` : `${r.name}\tmissing`);
    return 0;
  }
  if (sub === 'run') {
    try {
      const res = await runExternal({
        name: flags.name,
        cwd: typeof flags.cwd === 'string' ? path.resolve(flags.cwd) : process.cwd(),
        promptFile: typeof flags['prompt-file'] === 'string' ? flags['prompt-file'] : undefined,
        timeoutSec: Number(flags.timeout) || 900,
        passEnv: flags.env,
        command,
        env,
      });
      out(res.tail?.trim() ? res.tail.trim() : '(no output)');
      out(`\n[run-external] exit ${res.code} in ${res.ms}ms, log: ${res.logFile}`);
      return res.code;
    } catch (e) {
      err(`run-external: ${e.message}`);
      return 2;
    }
  }
  err('usage: run-external.mjs probe | run --name <label> [--cwd d] [--prompt-file f] [--timeout s] [--env NAME] -- <program> [args]');
  return 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = await main(process.argv.slice(2));
}
