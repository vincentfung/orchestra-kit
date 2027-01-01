#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Zero-dependency Node.js Stdio MCP Server strictly scoped to --host <antigravity|codex|zcode|dsh>.
// Supports both LSP-style Content-Length framing and newline-delimited JSON-RPC 2.0.

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { boardPath, loadBoard, run as runBoard } from '../../scripts/board.mjs';
import { ensureHostPanel, probeHealth } from '../../scripts/panel.mjs';
import { ensureCatalog, loadOverrides, routeQuery } from '../../skills/skill-dispatcher/scripts/skill-catalog.mjs';
import {
  initMemoryStore,
  proposeMemory,
  redactSecrets,
  resolveStoreDir,
  sliceMemoryForBrief,
} from '../../skills/team-memory/scripts/team-memory.mjs';
import {
  DEFAULT_SYNC_REPO,
  bootstrapCloudMemory,
  getSyncStatus,
  setupSync,
  syncNow,
  syncPull,
  syncPush,
} from '../../skills/team-memory/scripts/memory-sync.mjs';
import { redact, safeText, sanitizeId } from '../dispatch-hub/schema.mjs';
import { defaultSession, emitEvent, eventsDir, readHubLock } from '../dispatch-hub/store.mjs';
import { resolveActiveCodexSession } from '../adapters/transcripts/codex.mjs';
import { resolveActiveZcodeSession } from '../adapters/transcripts/zcode.mjs';
import { dshSessionsDir, listDshTranscripts } from '../adapters/transcripts/dsh.mjs';
import { evaluateThoughts } from '../dispatch-hub/memory-thoughts.mjs';

export const PROTOCOL_VERSION = '2024-11-05';
export const SERVER_INFO = {
  name: 'orchestra-kit-mcp',
  version: '2.6.2',
};

export const MAX_FRAME_BYTES = 4 * 1024 * 1024;
const HOST_RE = /^[a-z0-9][a-z0-9_-]{0,39}$/;

export function normalizeHostScope(rawHost, env = process.env) {
  const candidate = String(rawHost || env.ORCHESTRA_KIT_HOST_SCOPE || 'agent').trim().toLowerCase();
  if (!HOST_RE.test(candidate)) return 'agent';
  return candidate;
}

export function parseArgs(argv) {
  const out = { host: '', autoPanel: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      out.help = true;
    } else if (a === '--auto-panel') {
      out.autoPanel = true;
    } else if (a === '--host') {
      const val = argv[++i];
      if (!val || val.startsWith('--')) throw new Error('--host requires a value');
      out.host = val;
    } else if (a.startsWith('--host=')) {
      const val = a.slice('--host='.length);
      if (!val) throw new Error('--host requires a value');
      out.host = val;
    } else {
      throw new Error(`unknown argument: ${a}`);
    }
  }
  if (out.host) {
    const normalized = out.host.trim().toLowerCase();
    if (!HOST_RE.test(normalized)) {
      throw new Error(`invalid --host value: ${out.host}`);
    }
    out.host = normalized;
  }
  return out;
}

export const TOOLS = [
  {
    name: 'orchestra_board',
    description: 'Manage the host-scoped Orchestra Kit task board (docs/agent-team/board.json) and emit board.snapshot telemetry.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'init', 'add', 'start', 'update', 'subtask', 'check'] },
        project: { type: 'string', description: 'Project directory containing docs/agent-team/board.json (defaults to cwd)' },
        goal: { type: 'string' },
        id: { type: 'string', description: 'Task card ID (e.g. T1)' },
        title: { type: 'string' },
        role: { type: 'string' },
        tier: { type: 'string' },
        files: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
        },
        deps: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
        },
        doneWhen: { type: 'string' },
        subtasks: {
          oneOf: [
            { type: 'string', description: 'Pipe-separated subtask titles (e.g. "Step 1|Step 2") or JSON array (supported by action="add", "update", and "subtask")' },
            { type: 'array', items: { oneOf: [{ type: 'string' }, { type: 'object' }] } },
          ],
        },
        subtaskId: { type: 'string', description: 'Subtask ID for action="subtask" updates (e.g. S1)' },
        subtaskTitle: { type: 'string', description: 'Subtask title for action="subtask" add/rename' },
        subtaskStatus: { type: 'string', enum: ['todo', 'doing', 'done', 'failed', 'skipped'] },
        status: { type: 'string', enum: ['todo', 'doing', 'review', 'done', 'blocked'] },
        note: { type: 'string' },
        owner: { type: 'string' },
        session: { type: 'string', description: 'Optional host session ID override (auto-detected when omitted)' },
        force: { type: 'boolean' },
      },
      required: ['action'],
    },
  },
  {
    name: 'orchestra_skill_route',
    description: 'Ensure the local skill catalog and route a query or subtasks to matching skill candidates.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        subtasks: {
          oneOf: [
            { type: 'string' },
            { type: 'array', items: { type: 'string' } },
          ],
        },
        top: { type: 'number', minimum: 1, maximum: 20 },
        root: { type: 'string', description: 'Project root directory (defaults to cwd)' },
      },
    },
  },
  {
    name: 'orchestra_memory_slice',
    description: 'Read-only search over curated shared memory returning secret-redacted markdown snippets.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        domain: { type: 'string', description: 'Optional policy domain code for tiered L2 quota slicing.' },
        project_id: { type: 'string', description: 'Optional project identifier for tiered L3 quota slicing.' },
        workspace: { type: 'string', description: 'Optional workspace name for project-scoped boosting.' },
        maxChars: { type: 'number', minimum: 100, maximum: 20000 },
      },
      required: ['query'],
    },
  },
  {
    name: 'orchestra_memory_propose',
    description: 'Append a host-scoped memory proposal note into shared memory inbox for later consolidation.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string' },
        note: { type: 'string' },
        role: { type: 'string' },
        session: { type: 'string', description: 'Optional host session ID override (auto-detected when omitted)' },
      },
      required: ['note'],
    },
  },
  {
    name: 'orchestra_memory_sync',
    description: `Inspect, configure, bootstrap, or run multi-directional GitHub sync for shared memory (default private repo: ${DEFAULT_SYNC_REPO}).`,
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'pull', 'push', 'sync', 'setup', 'bootstrap'] },
        remoteUrl: { type: 'string' },
        repoName: { type: 'string' },
        createPrivate: { type: 'boolean' },
        localOnly: { type: 'boolean' },
        syncRole: { type: 'string', enum: ['primary', 'replica'] },
        branch: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'orchestra_emit_event',
    description: 'Validate and append a host-scoped telemetry event into events/<host>/.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string' },
        session: { type: 'string' },
        payload: { type: 'object', additionalProperties: true },
      },
      required: ['kind'],
    },
  },
  {
    name: 'orchestra_panel_url',
    description: 'Inspect or launch the isolated Orchestra Dispatch panel strictly for this host scope and verify live SSE viewer status (activeClients, displayVerified, needsHostOpen).',
    inputSchema: {
      type: 'object',
      properties: {
        ensureRunning: { type: 'boolean', default: true },
        openExternal: { type: 'boolean', default: false, description: 'Fallback only for hosts without a built-in browser. Keep false when opening in the host built-in browser.' },
        open: { type: 'boolean', description: 'Deprecated alias for openExternal (defaults to false).' },
        verifyWaitMs: { type: 'number', minimum: 0, maximum: 5000, default: 0, description: 'Optional milliseconds to poll /healthz for activeClients >= 1.' },
        port: { type: 'number', minimum: 0, maximum: 65535, default: 0 },
      },
    },
  },
];

function toolResult(data, isError = false) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
    isError,
  };
}

function cleanText(value) {
  return redact(redactSecrets(String(value ?? '')));
}

function toCsv(value) {
  if (Array.isArray(value)) return value.map((v) => String(v).trim()).filter(Boolean).join(',');
  if (typeof value === 'string') return value.trim();
  return '';
}

function resolveMcpSessionId({
  explicitSession = '',
  hostScope = '',
  env = process.env,
  projectDir = '',
  sessionState = null,
} = {}) {
  const exp = sanitizeId(explicitSession, '');
  const projKey = projectDir ? path.resolve(projectDir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : '';
  if (exp && exp !== 'default') {
    if (sessionState) {
      sessionState.stickySessionId = exp;
      if (projKey) sessionState.projectSessions.set(projKey, exp);
    }
    return exp;
  }
  const fromEnv = defaultSession(env, hostScope);
  if (fromEnv && fromEnv !== 'default') return fromEnv;
  if (projKey && sessionState?.projectSessions?.has(projKey)) {
    return sessionState.projectSessions.get(projKey);
  }
  let resolved = '';
  if (hostScope === 'codex') {
    resolved = resolveActiveCodexSession({ env, projectDir });
  } else if (hostScope === 'zcode') {
    resolved = resolveActiveZcodeSession({
      env,
      projectDir,
      preferSessionId: sessionState?.stickySessionId || '',
    });
  } else if (hostScope === 'dsh') {
    const first = listDshTranscripts(dshSessionsDir(env), { limit: 1 })[0];
    if (first?.id) resolved = first.id;
  }
  if (!resolved && sessionState?.stickySessionId) resolved = sessionState.stickySessionId;
  if (resolved && sessionState) {
    if (!sessionState.stickySessionId) sessionState.stickySessionId = resolved;
    if (projKey) sessionState.projectSessions.set(projKey, resolved);
  }
  return resolved;
}

function runBoardTool(args, { hostScope, env, sessionState }) {
  const action = String(args?.action || '').trim();
  if (!['list', 'init', 'add', 'start', 'update', 'subtask', 'check'].includes(action)) {
    return toolResult({ ok: false, host: hostScope, error: `unsupported board action: ${action || '(missing)'}` }, true);
  }
  const projectDir = args?.project ? path.resolve(String(args.project)) : process.cwd();
  const argv = [action];

  if (action === 'start' || action === 'update' || action === 'subtask') {
    if (!args?.id) {
      return toolResult({ ok: false, host: hostScope, error: `${action} requires id` }, true);
    }
    argv.push(String(args.id));
  }

  argv.push('--project', projectDir, '--json', '--no-publish');

  const encodeSubtasksArg = (raw) => {
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (Array.isArray(raw) && raw.length > 0) return JSON.stringify(raw);
    return '';
  };

  if (action === 'init') {
    if (typeof args.goal === 'string' && args.goal) argv.push('--goal', args.goal);
    if (args.force === true) argv.push('--force');
  } else if (action === 'add') {
    if (typeof args.title === 'string' && args.title) argv.push('--title', args.title);
    if (typeof args.role === 'string' && args.role) argv.push('--role', args.role);
    if (typeof args.tier === 'string' && args.tier) argv.push('--tier', args.tier);
    const filesCsv = toCsv(args.files);
    if (filesCsv) argv.push('--files', filesCsv);
    const depsCsv = toCsv(args.deps);
    if (depsCsv) argv.push('--deps', depsCsv);
    if (typeof args.doneWhen === 'string' && args.doneWhen) argv.push('--done-when', args.doneWhen);
    const subsArg = encodeSubtasksArg(args.subtasks);
    if (subsArg) argv.push('--subtasks', subsArg);
  } else if (action === 'start') {
    if (typeof args.owner === 'string' && args.owner) argv.push('--owner', args.owner);
    if (args.force === true) argv.push('--force');
  } else if (action === 'update') {
    if (typeof args.status === 'string' && args.status) argv.push('--status', args.status);
    if (typeof args.note === 'string' && args.note) argv.push('--note', args.note);
    if (typeof args.owner === 'string' && args.owner) argv.push('--owner', args.owner);
    const subsArg = encodeSubtasksArg(args.subtasks);
    if (subsArg) argv.push('--subtasks', subsArg);
  } else if (action === 'subtask') {
    const subsArg = encodeSubtasksArg(args.subtasks);
    if (subsArg) {
      argv.push('--subtasks', subsArg);
      if (typeof args.subtaskStatus === 'string' && args.subtaskStatus) argv.push('--status', args.subtaskStatus);
    } else if (typeof args.subtaskId === 'string' && args.subtaskId.trim()) {
      argv.push('--id', args.subtaskId.trim());
      if (typeof args.subtaskStatus === 'string' && args.subtaskStatus) argv.push('--status', args.subtaskStatus);
      if (typeof args.subtaskTitle === 'string' && args.subtaskTitle) argv.push('--title', args.subtaskTitle);
    } else if (typeof args.subtaskTitle === 'string' && args.subtaskTitle.trim()) {
      argv.push('--add', args.subtaskTitle.trim());
      if (typeof args.subtaskStatus === 'string' && args.subtaskStatus) argv.push('--status', args.subtaskStatus);
    } else {
      return toolResult({ ok: false, host: hostScope, error: 'subtask requires subtasks, subtaskId, or subtaskTitle' }, true);
    }
  }

  const stdout = [];
  const stderr = [];
  const code = runBoard(argv, {
    cwd: projectDir,
    env,
    out: (s) => stdout.push(s),
    err: (s) => stderr.push(s),
  });

  const outText = stdout.join('\n').trim();
  const errText = stderr.join('\n').trim();

  if (code !== 0 && !(action === 'check' && code === 2 && outText)) {
    return toolResult({
      ok: false,
      action,
      host: hostScope,
      code,
      error: errText || outText || `board exited with code ${code}`,
    }, true);
  }

  let parsed;
  try {
    parsed = JSON.parse(outText);
  } catch {
    return toolResult({
      ok: false,
      action,
      host: hostScope,
      error: errText || `unexpected board output: ${outText}`,
    }, true);
  }

  let eventEmitted = false;
  const resolvedSession = resolveMcpSessionId({
    explicitSession: args?.session,
    hostScope,
    env,
    projectDir,
    sessionState,
  });
  if (['init', 'add', 'start', 'update', 'subtask'].includes(action) && env.ORCHESTRA_KIT_NO_TELEMETRY !== '1') {
    try {
      const file = boardPath({ project: projectDir }, projectDir);
      const board = loadBoard(file);
      const ev = emitEvent(
        {
          kind: 'board.snapshot',
          ...(resolvedSession ? { session: resolvedSession } : {}),
          host: hostScope,
          goal: board.goal,
          tasks: board.tasks,
        },
        { env, hostScope },
      );
      eventEmitted = Boolean(ev);
    } catch {
      eventEmitted = false;
    }
  }

  if (action === 'list') {
    return toolResult({ ok: true, action, host: hostScope, ...parsed });
  }
  if (action === 'check') {
    return toolResult({ action, host: hostScope, ...parsed }, parsed.ok === false);
  }
  if (action === 'init') {
    let memoryThoughts = [];
    try {
      memoryThoughts = evaluateThoughts({
        storeDir: resolveStoreDir(null, env),
        query: String(args?.goal || ''),
        project: path.basename(projectDir),
        host: hostScope,
        sessionId: resolvedSession,
        recordEmit: env.ORCHESTRA_KIT_NO_TELEMETRY !== '1',
        env,
      });
    } catch {
      memoryThoughts = [];
    }
    return toolResult({
      ok: true, action, host: hostScope, session: resolvedSession || 'default', file: parsed.file, eventEmitted,
      ...(memoryThoughts.length ? { memoryThoughts } : {}),
    });
  }
  return toolResult({ ok: true, action, host: hostScope, session: resolvedSession || 'default', task: parsed, eventEmitted });
}

function runSkillRouteTool(args, { hostScope, env }) {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  const subtasks = Array.isArray(args?.subtasks)
    ? args.subtasks.map((s) => String(s).trim()).filter(Boolean)
    : typeof args?.subtasks === 'string' && args.subtasks.trim()
      ? args.subtasks.split('|').map((s) => s.trim()).filter(Boolean)
      : null;

  if (!query && (!subtasks || subtasks.length === 0)) {
    return toolResult({ ok: false, host: hostScope, error: 'query or subtasks is required' }, true);
  }

  const root = args?.root ? path.resolve(String(args.root)) : process.cwd();
  const topRaw = Number(args?.top);
  const top = Number.isFinite(topRaw) ? Math.min(Math.max(Math.trunc(topRaw), 1), 20) : 3;

  const scopedEnv = hostScope ? { ...env, ORCHESTRA_KIT_HOST_SCOPE: hostScope } : env;
  const catalog = ensureCatalog({ root, env: scopedEnv, hostScope });
  const overrides = loadOverrides(scopedEnv).data;
  const routed = routeQuery({ query, subtasks, catalog, overrides, top });

  // Strictly hot-path Tier 0 only (zero CLI spawning).
  let memoryThoughts = [];
  try {
    memoryThoughts = evaluateThoughts({
      storeDir: resolveStoreDir(null, env),
      query: [query, ...(subtasks || [])].filter(Boolean).join(' '),
      project: path.basename(root),
      host: hostScope,
      recordEmit: env.ORCHESTRA_KIT_NO_TELEMETRY !== '1',
      env,
    });
  } catch {
    memoryThoughts = [];
  }

  return toolResult({
    ok: true,
    host: hostScope,
    cacheHit: Boolean(catalog.cacheHit),
    catalogFile: catalog.catalogFile,
    ...routed,
    ...(memoryThoughts.length ? { memoryThoughts } : {}),
  });
}

function runMemorySliceTool(args, { hostScope, env }) {
  const query = typeof args?.query === 'string' ? args.query.trim() : '';
  if (!query) {
    return toolResult({ ok: false, host: hostScope, error: 'query is required' }, true);
  }
  const maxRaw = Number(args?.maxChars);
  const maxChars = Number.isFinite(maxRaw) && maxRaw > 0 ? Math.min(Math.trunc(maxRaw), 20000) : 1800;
  const storeDir = resolveStoreDir(null, env);
  const sliced = sliceMemoryForBrief(storeDir, {
    task: query,
    domain: typeof args?.domain === 'string' ? args.domain.trim() : '',
    project_id: typeof args?.project_id === 'string' ? args.project_id.trim() : (typeof args?.projectId === 'string' ? args.projectId.trim() : ''),
    workspace: typeof args?.workspace === 'string' ? args.workspace.trim() : '',
    limit: 5,
    maxBytes: maxChars,
    env,
  });

  let markdown = cleanText(sliced.markdown || '');
  if (markdown.length > maxChars) {
    markdown = `${markdown.slice(0, Math.max(0, maxChars - 3))}...`;
  }

  const items = (sliced.items || []).map((item) => ({
    relPath: item.relPath,
    type: item.type,
    ...(item.domain ? { domain: item.domain } : {}),
    ...(item.project_id ? { project_id: item.project_id } : {}),
    ...(item.lifecycle ? { lifecycle: item.lifecycle } : {}),
    title: cleanText(item.title),
    snippet: cleanText(item.snippet || item.description || ''),
    score: item.score,
  }));

  return toolResult({
    ok: true,
    host: hostScope,
    readOnly: true,
    storeDir,
    mode: sliced.mode || 'zero-config',
    ...(sliced.domain ? { domain: sliced.domain } : {}),
    ...(sliced.project_id ? { project_id: sliced.project_id } : {}),
    ...(sliced.quota ? { quota: sliced.quota } : {}),
    count: items.length,
    markdown,
    items,
  });
}

function runMemoryProposeTool(args, { hostScope, env, sessionState }) {
  const note = typeof args?.note === 'string' ? args.note.trim() : '';
  if (!note) {
    return toolResult({ ok: false, host: hostScope, error: 'note is required' }, true);
  }
  const storeDir = resolveStoreDir(null, env);
  if (!fs.existsSync(path.join(storeDir, 'MEMORY.md'))) {
    initMemoryStore(storeDir);
  }
  const resolvedSession = resolveMcpSessionId({
    explicitSession: args?.session,
    hostScope,
    env,
    sessionState,
  });
  const res = proposeMemory(storeDir, {
    agent: hostScope,
    role: typeof args?.role === 'string' && args.role.trim() ? args.role.trim() : 'worker',
    task: typeof args?.task === 'string' && args.task.trim() ? args.task.trim() : null,
    note,
    sessionId: resolvedSession,
    env,
  });
  if (env.ORCHESTRA_KIT_NO_TELEMETRY !== '1') {
    try {
      emitEvent({
        kind: 'memory.activity',
        host: hostScope,
        ...(resolvedSession ? { session: resolvedSession } : {}),
        action: 'cmd',
        target: 'propose',
        detail: safeText(note, 120),
      }, { env, hostScope });
    } catch {
      // fail open
    }
  }
  return toolResult({
    ok: true,
    host: hostScope,
    file: res.file,
    day: res.day,
    agent: res.agent,
    session: resolvedSession || 'default',
    ...(res.deviceId ? { deviceId: res.deviceId } : {}),
  });
}

function runMemorySyncTool(args, { hostScope, env }) {
  const action = String(args?.action || 'status').trim().toLowerCase();
  const storeDir = resolveStoreDir(null, env);
  let res;
  switch (action) {
    case 'status':
      res = { ok: true, ...getSyncStatus({ storeDir, env }) };
      break;
    case 'pull':
      res = syncPull({ storeDir, env });
      break;
    case 'push':
      res = syncPush({ storeDir, env });
      break;
    case 'sync':
      res = syncNow({ storeDir, env });
      break;
    case 'setup':
      if (args?.localOnly === true) {
        res = setupSync({
          storeDir,
          env,
          repoName: typeof args?.repoName === 'string' && args.repoName.trim() ? args.repoName.trim() : DEFAULT_SYNC_REPO,
          localOnly: true,
          syncRole: args?.syncRole === 'replica' ? 'replica' : 'primary',
          branch: typeof args?.branch === 'string' && args.branch.trim() ? args.branch.trim() : 'main',
        });
      } else {
        res = {
          ok: false,
          reason: 'human-github-auth-required',
          verificationRequired: true,
          error: 'Binding or changing a GitHub memory sync repository requires interactive GitHub authorization code verification in the Orchestra Dispatch panel (Memory -> Configure Sync).',
        };
      }
      break;
    case 'bootstrap': {
      const envRemote = String(env.SHARED_MEMORY_REMOTE || '').trim();
      const argRemote = typeof args?.remoteUrl === 'string' ? args.remoteUrl.trim() : '';
      if (argRemote && argRemote !== envRemote) {
        res = {
          ok: false,
          reason: 'mcp-remote-override-rejected',
          error: 'Cloud bootstrap only allows the pre-configured SHARED_MEMORY_REMOTE environment variable.',
        };
        break;
      }
      res = bootstrapCloudMemory({
        storeDir,
        env,
        remoteUrl: envRemote,
        token: env.SHARED_MEMORY_GIT_TOKEN || '',
        branch: typeof args?.branch === 'string' && args.branch.trim() ? args.branch.trim() : 'main',
        syncRole: args?.syncRole === 'primary' ? 'primary' : 'replica',
      });
      break;
    }
    default:
      return toolResult({ ok: false, host: hostScope, error: `unsupported memory sync action: ${action}` }, true);
  }
  return toolResult({ host: hostScope, action, ...res }, res?.ok === false);
}

function runEmitEventTool(args, { hostScope, env, sessionState }) {
  const kind = typeof args?.kind === 'string' ? args.kind.trim() : '';
  if (!kind) {
    return toolResult({ ok: false, host: hostScope, error: 'kind is required' }, true);
  }
  const extra = args?.payload && typeof args.payload === 'object' && !Array.isArray(args.payload)
    ? args.payload
    : {};
  const resolvedSession = resolveMcpSessionId({
    explicitSession: args?.session,
    hostScope,
    env,
    sessionState,
  });

  const rawEvent = {
    ...extra,
    kind,
    ...(resolvedSession ? { session: resolvedSession } : {}),
    host: hostScope,
  };

  const ev = emitEvent(rawEvent, { env, hostScope });
  if (!ev) {
    return toolResult({ ok: false, host: hostScope, error: `invalid event payload for kind: ${kind}` }, true);
  }

  return toolResult({
    ok: true,
    host: hostScope,
    event: ev,
    file: path.join(eventsDir(env, hostScope), `${ev.session}.ndjson`),
  });
}

function panelRecommendedAction({ running, displayVerified, versionMismatch, url }) {
  if (!running) {
    return 'Call orchestra_panel_url with ensureRunning: true to start the host-scoped panel backend.';
  }
  if (versionMismatch) {
    return `Panel version differs from MCP server (${SERVER_INFO.version}). Call orchestra_panel_url with ensureRunning: true to restart on ${SERVER_INFO.version}.`;
  }
  if (displayVerified) {
    return 'Panel is live and verified (activeClients >= 1). Focus the existing built-in browser tab if it is not visible.';
  }
  return `Open or focus ${url} in the host built-in browser, then confirm displayVerified: true by calling orchestra_panel_url with ensureRunning: false. Only pass openExternal: true if the host has no built-in browser.`;
}

async function runPanelUrlTool(args, { hostScope, env, panelLauncher }) {
  const ensureRunning = args?.ensureRunning !== false;
  const openExternal = args?.openExternal === true || (args?.openExternal === undefined && args?.open === true);
  const verifyWaitRaw = Number(args?.verifyWaitMs);
  const verifyWaitMs = Number.isFinite(verifyWaitRaw) ? Math.min(Math.max(Math.trunc(verifyWaitRaw), 0), 5000) : 0;
  const portRaw = Number(args?.port);
  const port = Number.isInteger(portRaw) && portRaw >= 0 && portRaw < 65536 ? portRaw : 0;

  if (!ensureRunning) {
    const lock = readHubLock(env, hostScope);
    if (lock?.port && lock?.url) {
      const health = await probeHealth(Number(lock.port));
      const scopeOk = !hostScope || hostScope === 'agent' ? !health?.hostScope || health.hostScope === hostScope : health?.hostScope === hostScope;
      if (health?.ok && scopeOk) {
        const activeClients = Number(health?.activeClients || 0);
        const displayVerified = activeClients > 0;
        const panelVersion = health?.version || null;
        const versionMismatch = Boolean(panelVersion && panelVersion !== SERVER_INFO.version);
        return toolResult({
          ok: true,
          running: true,
          reused: true,
          host: hostScope,
          url: lock.url,
          origin: lock.origin || `http://127.0.0.1:${lock.port}`,
          port: Number(lock.port),
          isolated: true,
          panelVersion,
          expectedVersion: SERVER_INFO.version,
          versionMismatch,
          activeClients,
          displayVerified,
          needsHostOpen: !displayVerified,
          launchAttempted: false,
          recommendedAction: panelRecommendedAction({ running: true, displayVerified, versionMismatch, url: lock.url }),
        });
      }
    }
    return toolResult({
      ok: true,
      running: false,
      host: hostScope,
      url: null,
      origin: null,
      port: null,
      isolated: true,
      activeClients: 0,
      displayVerified: false,
      needsHostOpen: true,
      launchAttempted: false,
      recommendedAction: panelRecommendedAction({ running: false, displayVerified: false, url: null }),
    });
  }

  const launcher = typeof panelLauncher === 'function' ? panelLauncher : ensureHostPanel;
  const panel = await launcher({
    hostScope,
    port,
    env,
    reuse: true,
    spawnDetached: true,
    autoOpen: openExternal,
    verifyWaitMs,
    version: SERVER_INFO.version,
  });

  if (panel?.host && panel.host !== hostScope) {
    return toolResult({
      ok: false,
      host: hostScope,
      error: `panel host mismatch: expected ${hostScope}, got ${panel.host}`,
    }, true);
  }

  const url = panel?.url || null;
  const activeClients = Number(panel?.activeClients || 0);
  const displayVerified = Boolean(panel?.displayVerified ?? activeClients > 0);
  const needsHostOpen = Boolean(panel?.needsHostOpen ?? !displayVerified);
  const launchAttempted = Boolean(panel?.launchAttempted ?? false);

  return toolResult({
    ok: true,
    running: true,
    reused: Boolean(panel?.reused),
    host: hostScope,
    url,
    origin: panel?.origin || (panel?.port ? `http://127.0.0.1:${panel.port}` : null),
    port: Number(panel?.port || 0),
    isolated: true,
    activeClients,
    displayVerified,
    needsHostOpen,
    launchAttempted,
    recommendedAction: panelRecommendedAction({ running: true, displayVerified, url }),
  });
}

function rpcOk(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function rpcErr(id, code, message, data) {
  return {
    jsonrpc: '2.0',
    id: id === undefined ? null : id,
    error: { code, message, ...(data !== undefined ? { data } : {}) },
  };
}

export function createMcpHandler({ hostScope, env = process.env, panelLauncher = null } = {}) {
  const scope = normalizeHostScope(hostScope, env);
  const sessionState = { stickySessionId: '', projectSessions: new Map() };

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return rpcErr(null, -32600, 'Invalid Request');
    }
    if (msg.jsonrpc !== undefined && msg.jsonrpc !== '2.0') {
      return rpcErr(msg.id ?? null, -32600, 'Invalid Request: jsonrpc must be "2.0"');
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const method = msg.method;
    if (typeof method !== 'string' || !method) {
      return hasId ? rpcErr(msg.id, -32600, 'Invalid Request: missing method') : null;
    }

    if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
      return hasId ? rpcOk(msg.id, {}) : null;
    }

    if (!hasId) {
      return null;
    }

    if (method === 'initialize') {
      return rpcOk(msg.id, {
        protocolVersion: PROTOCOL_VERSION,
        capabilities: { tools: {} },
        serverInfo: SERVER_INFO,
      });
    }

    if (method === 'ping') {
      return rpcOk(msg.id, {});
    }

    if (method === 'tools/list') {
      return rpcOk(msg.id, { tools: TOOLS });
    }

    if (method === 'tools/call') {
      const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
      const name = params.name;
      const args = params.arguments && typeof params.arguments === 'object' ? params.arguments : {};
      if (typeof name !== 'string' || !name) {
        return rpcErr(msg.id, -32602, 'Invalid params: missing tool name');
      }

      try {
        switch (name) {
          case 'orchestra_board':
            return rpcOk(msg.id, runBoardTool(args, { hostScope: scope, env, sessionState }));
          case 'orchestra_skill_route':
            return rpcOk(msg.id, runSkillRouteTool(args, { hostScope: scope, env }));
          case 'orchestra_memory_slice':
            return rpcOk(msg.id, runMemorySliceTool(args, { hostScope: scope, env }));
          case 'orchestra_memory_propose':
            return rpcOk(msg.id, runMemoryProposeTool(args, { hostScope: scope, env, sessionState }));
          case 'orchestra_memory_sync':
            return rpcOk(msg.id, runMemorySyncTool(args, { hostScope: scope, env }));
          case 'orchestra_emit_event':
            return rpcOk(msg.id, runEmitEventTool(args, { hostScope: scope, env, sessionState }));
          case 'orchestra_panel_url':
            return rpcOk(msg.id, await runPanelUrlTool(args, { hostScope: scope, env, panelLauncher }));
          default:
            return rpcErr(msg.id, -32602, `Unknown tool: ${name}`);
        }
      } catch (err) {
        return rpcOk(msg.id, toolResult({ ok: false, host: scope, error: err?.message || String(err) }, true));
      }
    }

    return rpcErr(msg.id, -32601, `Method not found: ${method}`);
  }

  handleMessage.handleMessage = handleMessage;
  handleMessage.handleRequest = handleMessage;
  handleMessage.hostScope = scope;
  handleMessage.tools = TOOLS;
  return handleMessage;
}

export function encodeFrame(message, framing = 'newline') {
  const json = JSON.stringify(message);
  if (framing === 'content-length') {
    const bytes = Buffer.byteLength(json, 'utf8');
    return `Content-Length: ${bytes}\r\n\r\n${json}`;
  }
  return `${json}\n`;
}

function findHeaderSeparator(buf) {
  const crlf = buf.indexOf('\r\n\r\n');
  const lf = buf.indexOf('\n\n');
  if (crlf === -1 && lf === -1) return null;
  if (crlf === -1) return { index: lf, length: 2 };
  if (lf === -1) return { index: crlf, length: 4 };
  return crlf < lf ? { index: crlf, length: 4 } : { index: lf, length: 2 };
}

function trimLeadingWhitespace(buf) {
  let offset = 0;
  while (offset < buf.length) {
    const b = buf[offset];
    if (b === 0x0d || b === 0x0a || b === 0x20 || b === 0x09) offset += 1;
    else break;
  }
  return offset > 0 ? buf.subarray(offset) : buf;
}

export function runStdioServer({
  hostScope,
  env = process.env,
  stdin = process.stdin,
  stdout = process.stdout,
  panelLauncher = null,
  autoPanel = false,
} = {}) {
  const handler = createMcpHandler({ hostScope, env, panelLauncher });
  let buffer = Buffer.alloc(0);
  let lastFraming = 'newline';
  let ended = false;
  let pending = 0;
  let autoPanelStarted = false;

  const safeWrite = (text) => {
    try {
      if (!stdout.destroyed) stdout.write(text);
    } catch {
      // ignore EPIPE / closed stdout
    }
  };
  stdin.on?.('error', () => {
    ended = true;
    maybeFinish();
  });
  stdout.on?.('error', () => {
    ended = true;
    maybeFinish();
  });

  const maybeAutoPanel = () => {
    if (!autoPanel || autoPanelStarted) return;
    if (env.ORCHESTRA_KIT_NO_AUTO_PANEL === '1') return;
    autoPanelStarted = true;
    const launcher = typeof panelLauncher === 'function' ? panelLauncher : ensureHostPanel;
    void Promise.resolve()
      .then(() => launcher({ hostScope: handler.hostScope, env, reuse: true, spawnDetached: true, autoOpen: false, version: SERVER_INFO.version }))
      .catch(() => {});
  };
  let resolveDone;
  const done = new Promise((resolve) => {
    resolveDone = resolve;
  });

  const maybeFinish = () => {
    if (ended && pending === 0) resolveDone();
  };

  const dispatchRaw = (rawText, framing) => {
    lastFraming = framing;
    pending += 1;
    (async () => {
      let msg;
      try {
        msg = JSON.parse(rawText);
      } catch {
        safeWrite(encodeFrame(rpcErr(null, -32700, 'Parse error'), framing));
        return;
      }

      maybeAutoPanel();

      if (Array.isArray(msg)) {
        const responses = [];
        for (const item of msg) {
          const res = await handler.handleMessage(item);
          if (res) responses.push(res);
        }
        if (responses.length) {
          safeWrite(encodeFrame(responses, framing));
        }
        return;
      }

      const res = await handler.handleMessage(msg);
      if (res) {
        safeWrite(encodeFrame(res, framing));
      }
    })().catch((err) => {
      safeWrite(encodeFrame(rpcErr(null, -32603, err?.message || 'Internal error'), framing));
    }).finally(() => {
      pending -= 1;
      maybeFinish();
    });
  };

  const drainBuffer = (isEnd = false) => {
    while (buffer.length > 0) {
      buffer = trimLeadingWhitespace(buffer);
      if (buffer.length === 0) break;

      const first = buffer[0];
      if (first === 0x7b || first === 0x5b) {
        const nl = buffer.indexOf(0x0a);
        if (nl === -1) {
          if (!isEnd) break;
          const line = buffer.toString('utf8').trim();
          buffer = Buffer.alloc(0);
          if (line) dispatchRaw(line, 'newline');
          break;
        }
        const line = buffer.subarray(0, nl).toString('utf8').trim();
        buffer = buffer.subarray(nl + 1);
        if (line) dispatchRaw(line, 'newline');
        continue;
      }

      const sep = findHeaderSeparator(buffer);
      if (!sep) {
        const nl = buffer.indexOf(0x0a);
        if (nl !== -1) {
          const firstLine = buffer.subarray(0, nl).toString('utf8').trim();
          if (!/^[A-Za-z0-9-]+\s*:/.test(firstLine)) {
            buffer = buffer.subarray(nl + 1);
            if (firstLine) dispatchRaw(firstLine, lastFraming);
            continue;
          }
        }
        if (isEnd) {
          const rest = buffer.toString('utf8').trim();
          buffer = Buffer.alloc(0);
          if (rest) dispatchRaw(rest, lastFraming);
        }
        break;
      }

      const headerText = buffer.subarray(0, sep.index).toString('ascii');
      const lenMatch = headerText.match(/(?:^|\r?\n)content-length\s*:\s*(\d+)/i);
      const bodyStart = sep.index + sep.length;
      if (!lenMatch) {
        buffer = buffer.subarray(bodyStart);
        safeWrite(encodeFrame(rpcErr(null, -32600, 'Invalid Request: missing Content-Length'), 'content-length'));
        continue;
      }

      const contentLength = Number(lenMatch[1]);
      if (!Number.isFinite(contentLength) || contentLength < 0 || contentLength > MAX_FRAME_BYTES) {
        buffer = buffer.subarray(bodyStart);
        safeWrite(encodeFrame(rpcErr(null, -32600, `Invalid Request: Content-Length out of range (max ${MAX_FRAME_BYTES})`), 'content-length'));
        continue;
      }

      if (buffer.length < bodyStart + contentLength) {
        break;
      }

      const bodyText = buffer.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
      buffer = buffer.subarray(bodyStart + contentLength);
      dispatchRaw(bodyText, 'content-length');
    }
  };

  stdin.on('data', (chunk) => {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (buffer.length + buf.length > MAX_FRAME_BYTES + 4096) {
      buffer = Buffer.alloc(0);
      safeWrite(encodeFrame(rpcErr(null, -32600, `Invalid Request: frame exceeds ${MAX_FRAME_BYTES} bytes`), lastFraming));
      return;
    }
    buffer = Buffer.concat([buffer, buf]);
    drainBuffer(false);
  });

  stdin.on('end', () => {
    drainBuffer(true);
    ended = true;
    maybeFinish();
  });

  stdin.resume?.();
  return { handler, done };
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`orchestra-kit-mcp: ${err.message}\n`);
    process.exit(1);
  }
  if (parsed.help) {
    process.stdout.write('Usage: server.mjs --host <antigravity|codex|zcode|dsh> [--auto-panel]\n');
    process.exit(0);
  }
  const scope = normalizeHostScope(parsed.host, process.env);
  const { done } = runStdioServer({ hostScope: scope, env: process.env, autoPanel: parsed.autoPanel });
  await done;
}
