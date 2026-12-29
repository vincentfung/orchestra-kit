// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Folds a stream of normalized events into one session state, and renders it
// as the JSON snapshot that the dispatch panel consumes.

import { DEFAULT_USD_TO_CNY, estimateCostUsd, estimateModelsCostUsd, estimateModelSavings, resolveModelPrice } from './pricing.mjs';

const RECENT_TOOLS = 200;
const RECENT_CALLS = 20;

export function shortModelLabel(raw = '') {
  const s = String(raw || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (/gemini[\s-]*4[\s-]*hydrogen/i.test(s)) return 'Hydrogen';
  if (/gemini[\s-]*4[\s-]*neon/i.test(s)) return 'Neon';
  if (/gemini[\s-]*4[\s-]*carbon/i.test(s)) return 'Carbon';
  if (/gemini[\s-]*4[\s-]*argon/i.test(s)) return 'Argon';
  if (/gemini[\s-]*helium/i.test(s)) return 'Helium';
  const gm = /gemini[\s-]*(\d+(?:\.\d+)?)[\s-]+([a-z0-9]+)/i.exec(s);
  if (gm) {
    const tier = gm[2].charAt(0).toUpperCase() + gm[2].slice(1).toLowerCase();
    return `${gm[1]} ${tier}`;
  }
  const cm = /claude[\s-]*(opus|sonnet|haiku)(?:[\s-]+(\d+)(?:[.-](\d{1,2})(?![0-9]))?)?/i.exec(s);
  if (cm) {
    const fam = cm[1].charAt(0).toUpperCase() + cm[1].slice(1).toLowerCase();
    if (cm[2] && cm[3]) return `${fam} ${cm[2]}.${cm[3]}`;
    if (cm[2]) return `${fam} ${cm[2]}`;
    return fam;
  }
  if (/^gpt[-\s]/i.test(s)) return s.replace(/^gpt[-\s]+/i, 'GPT-').toUpperCase().slice(0, 18);
  return s.slice(0, 18);
}

export function estimateContextWindow(model = '') {
  const m = String(model || '').toLowerCase();
  if (!m) return 200_000;
  if (/gemini/.test(m)) return 1_000_000;
  if (/gpt[-\s]*[56]/i.test(m)) return 258_400;
  if (/deepseek/.test(m)) return 128_000;
  if (/qwen/.test(m)) return 131_072;
  if (/(?:^|[\s/_-])o[134](?:$|[\s/_-])/.test(m)) return 200_000;
  return 200_000;
}

export function createState(sessionId = 'default') {
  return {
    rev: 0,
    turnSeq: 0,
    session: {
      id: sessionId,
      host: '',
      title: '',
      model: '',
      workspace: '',
      contextWindow: null,
      contextWindows: {},
      startedAt: null,
      lastActivityAt: null,
      phase: 'idle',
    },
    plan: { items: [], focus: '', updatedAt: null },
    tools: { byId: new Map(), order: [], counts: {}, total: 0, errors: 0 },
    bots: new Map(),
    skills: new Map(),
    usage: { input: 0, cacheRead: 0, output: 0, requests: 0, models: {}, lastContextTokens: 0, lastInput: 0, lastCacheRead: 0, lastOutput: 0, lastModel: '' },
    telemetry: { recentCalls: [], compactions: 0, injects: 0, prunes: 0, quota: null },
    board: { goal: '', tasks: [], updatedAt: null },
    memoryActivity: { injected: false, readFiles: new Set(), commands: [] },
    summary: { asks: [], lastAsk: '', lastOutcome: '', userTurns: 0 },
    notes: [],
  };
}

function ms(ts) {
  const t = Date.parse(ts);
  return Number.isFinite(t) ? t : null;
}

export function applyEvent(state, ev) {
  if (!ev || typeof ev !== 'object') return;
  const t = ms(ev.ts);
  state.rev += 1;
  const s = state.session;
  if (ev.host && !s.host) s.host = ev.host;
  if (t != null && (s.lastActivityAt == null || t > s.lastActivityAt)) s.lastActivityAt = t;
  if (t != null && (s.startedAt == null || t < s.startedAt)) s.startedAt = t;

  switch (ev.kind) {
    case 'session.start':
      if (ev.title && !s.title) s.title = ev.title;
      const prevModel = s.model;
      if (ev.model && ev.model !== prevModel) {
        s.model = ev.model;
        state.usage.lastModel = ev.model;
        if (!(Number.isFinite(ev.contextWindow) && ev.contextWindow > 0)) {
          if (!prevModel && s.contextWindow > 0) {
            (s.contextWindows ||= {})[ev.model] = s.contextWindow;
          } else {
            s.contextWindow = s.contextWindows?.[ev.model] || null;
          }
        }
      }
      if (ev.workspace) s.workspace = ev.workspace;
      if (Number.isFinite(ev.contextWindow) && ev.contextWindow > 0) {
        s.contextWindow = ev.contextWindow;
        if (s.model) (s.contextWindows ||= {})[s.model] = ev.contextWindow;
      }
      break;
    case 'session.phase':
      s.phase = ev.phase;
      break;
    case 'plan.update':
      state.plan.items = ev.items.map((i) => ({ title: i.title, status: i.status }));
      state.plan.updatedAt = t;
      break;
    case 'plan.focus':
      state.plan.focus = ev.text;
      break;
    case 'tool.start': {
      const tools = state.tools;
      const existing = tools.byId.get(ev.id);
      if (existing) {
        if (ev.name && existing.name === 'tool') existing.name = ev.name;
        if (ev.summary && !existing.summary) existing.summary = ev.summary;
        if (ev.bot && !existing.bot) existing.bot = ev.bot;
        break;
      }
      tools.total += 1;
      tools.counts[ev.name] = (tools.counts[ev.name] || 0) + 1;
      tools.byId.set(ev.id, {
        id: ev.id,
        name: ev.name,
        summary: ev.summary,
        bot: ev.bot,
        quiet: ev.quiet === true,
        status: 'running',
        startedAt: t,
        endedAt: null,
        ms: null,
      });
      tools.order.push(ev.id);
      while (tools.order.length > RECENT_TOOLS) tools.byId.delete(tools.order.shift());
      break;
    }
    case 'tool.end': {
      const tools = state.tools;
      let rec = tools.byId.get(ev.id);
      if (!rec) {
        rec = { id: ev.id, name: 'tool', summary: '', bot: '', quiet: false, startedAt: t, endedAt: null, ms: null, status: 'running' };
        tools.byId.set(ev.id, rec);
        tools.order.push(ev.id);
        tools.total += 1;
      }
      rec.status = ev.ok ? 'ok' : 'error';
      rec.endedAt = t;
      rec.ms = ev.ms != null ? ev.ms : rec.startedAt != null && t != null ? Math.max(0, t - rec.startedAt) : null;
      if (!ev.ok) tools.errors += 1;
      break;
    }
    case 'bot.start':
      state.bots.set(ev.id, {
        id: ev.id,
        parentBotId: ev.parentBotId || '',
        role: ev.role || ev.type || 'bot',
        type: ev.type,
        tier: ev.tier,
        task: ev.task,
        external: ev.external === true,
        childSession: ev.childSession || '',
        model: ev.model || '',
        status: 'running',
        runSeq: state.turnSeq || 1,
        startedAt: t,
        endedAt: null,
        note: '',
      });
      break;
    case 'bot.link': {
      const bot = state.bots.get(ev.id);
      if (bot) {
        if (ev.parentBotId && !bot.parentBotId) bot.parentBotId = ev.parentBotId;
        if (ev.childSession) bot.childSession = ev.childSession;
        if (ev.role && (!bot.role || /^(?:bot|subagent|worker)$/i.test(bot.role) || bot.role === bot.type)) bot.role = ev.role;
        if (ev.type && (!bot.type || /^subagent$/i.test(bot.type))) bot.type = ev.type;
        if (ev.task && !bot.task) bot.task = ev.task;
        if (ev.tier && !bot.tier) bot.tier = ev.tier;
        if (ev.model && !bot.model) bot.model = ev.model;
      }
      break;
    }
    case 'bot.end': {
      const bot = state.bots.get(ev.id);
      if (bot) {
        bot.status = ev.ok ? 'done' : 'failed';
        bot.endedAt = t;
        bot.note = ev.note || '';
      }
      break;
    }
    case 'skill.assign': {
      const cur = state.skills.get(ev.skill) || { skill: ev.skill, subtask: '', uses: 0 };
      cur.uses += 1;
      if (ev.subtask) cur.subtask = ev.subtask;
      state.skills.set(ev.skill, cur);
      break;
    }
    case 'usage': {
      const u = state.usage;
      u.input += ev.input;
      u.cacheRead += ev.cacheRead;
      u.output += ev.output;
      u.requests += 1;
      const stepCtx = ev.input + ev.cacheRead + ev.output;
      u.lastContextTokens = stepCtx;
      u.lastInput = ev.input;
      u.lastCacheRead = ev.cacheRead;
      u.lastOutput = ev.output;
      const effectiveModel = ev.model || u.lastModel || s.model || 'unknown';
      if (ev.model) u.lastModel = ev.model;
      const m = (u.models[effectiveModel] ||= {
        requests: 0,
        input: 0,
        cacheRead: 0,
        output: 0,
        lastContextTokens: 0,
        maxContextTokens: 0,
        planReqs: 0,
        execReqs: 0,
        reviewReqs: 0,
        lastMode: '',
        lastAt: null,
      });
      m.requests += 1;
      m.input += ev.input;
      m.cacheRead += ev.cacheRead;
      m.output += ev.output;
      m.lastContextTokens = stepCtx;
      m.maxContextTokens = Math.max(m.maxContextTokens || 0, stepCtx);
      m.lastAt = t;
      if (ev.execMode === 'plan') { m.planReqs = (m.planReqs || 0) + 1; m.lastMode = 'plan'; }
      else if (ev.execMode === 'exec') { m.execReqs = (m.execReqs || 0) + 1; m.lastMode = 'exec'; }
      else if (ev.execMode === 'review') { m.reviewReqs = (m.reviewReqs || 0) + 1; m.lastMode = 'review'; }
      if (!state.telemetry) state.telemetry = { recentCalls: [], compactions: 0, injects: 0, prunes: 0, quota: null };
      const promptTot = ev.input + ev.cacheRead;
      state.telemetry.recentCalls.push({
        seq: u.requests,
        ts: t,
        model: ev.model || u.lastModel || s.model || '',
        input: ev.input,
        cacheRead: ev.cacheRead,
        output: ev.output,
        total: ev.input + ev.cacheRead + ev.output,
        cacheHitPct: promptTot > 0 ? Number(((ev.cacheRead / promptTot) * 100).toFixed(1)) : 0,
        durationMs: ev.durationMs ?? null,
      });
      if (state.telemetry.recentCalls.length > RECENT_CALLS) state.telemetry.recentCalls.shift();
      break;
    }
    case 'context.event': {
      if (!state.telemetry) state.telemetry = { recentCalls: [], compactions: 0, injects: 0, prunes: 0, quota: null };
      if (ev.action === 'compact') state.telemetry.compactions += 1;
      else if (ev.action === 'inject') state.telemetry.injects += 1;
      else if (ev.action === 'prune') state.telemetry.prunes += 1;
      break;
    }
    case 'quota.update': {
      if (!state.telemetry) state.telemetry = { recentCalls: [], compactions: 0, injects: 0, prunes: 0, quota: null };
      state.telemetry.quota = {
        provider: ev.provider || state.session.host || '',
        updatedAt: t,
        windows: Array.isArray(ev.windows) ? ev.windows.map((w) => ({ ...w })) : [],
      };
      break;
    }
    case 'board.snapshot':
      state.board = { goal: ev.goal, tasks: ev.tasks, updatedAt: t };
      break;
    case 'memory.activity': {
      const ma = state.memoryActivity;
      if (ev.action === 'inject') ma.injected = true;
      else if (ev.action === 'read' && ev.target) ma.readFiles.add(ev.target);
      else if (ev.action === 'cmd') {
        ma.commands.push({ action: ev.target, detail: ev.detail, at: t });
        if (ma.commands.length > 15) ma.commands.shift();
      }
      break;
    }
    case 'session.summary': {
      const sm = state.summary;
      if (ev.lastAsk) {
        sm.userTurns += 1;
        state.turnSeq = (state.turnSeq || 0) + 1;
        sm.lastAsk = ev.lastAsk;
        const idx = sm.asks.indexOf(ev.lastAsk);
        if (idx !== -1) sm.asks.splice(idx, 1);
        sm.asks.push(ev.lastAsk);
        if (sm.asks.length > 6) sm.asks.shift();
      }
      if (ev.lastOutcome) sm.lastOutcome = ev.lastOutcome;
      break;
    }
    case 'note':
      state.notes.push({ at: t, text: ev.text });
      if (state.notes.length > 20) state.notes.shift();
      break;
    default:
      break;
  }
}

function pct(done, total) {
  return total > 0 ? Math.round((done / total) * 100) : 0;
}

function deriveBotTelemetry(b, child, now) {
  if (!child) {
    const livePhase = b.status === 'done' ? 'done' : b.status === 'failed' ? 'failed' : 'starting';
    return {
      childSession: b.childSession || '',
      model: b.model || '',
      shortModel: shortModelLabel(b.model || ''),
      contextTokens: 0,
      contextWindow: null,
      contextPercent: null,
      totalTokens: 0,
      requests: 0,
      toolCount: 0,
      toolErrors: 0,
      currentTool: null,
      recentTools: [],
      focus: '',
      steps: null,
      lastOutcome: '',
      livePhase,
      activityLine: b.note || b.task || '',
    };
  }

  const model = child.usage.lastModel || child.session.model || b.model || '';
  const shortModel = shortModelLabel(model);
  const contextTokens = child.usage.lastContextTokens || 0;
  const contextWindow = child.session.contextWindows?.[model] || (model === child.session.model && child.session.contextWindow) || estimateContextWindow(model);
  const contextPercent = contextTokens > 0
    ? Math.min(100, Number(((contextTokens / contextWindow) * 100).toFixed(1)))
    : null;
  const totalTokens = child.usage.input + child.usage.cacheRead + child.usage.output;
  const requests = child.usage.requests || 0;

  const visibleTools = child.tools.order
    .map((id) => child.tools.byId.get(id))
    .filter((x) => x && !x.quiet);
  const runningTools = visibleTools.filter((x) => x.status === 'running');
  const finishedTools = visibleTools.filter((x) => x.status !== 'running');
  const active = runningTools.length ? runningTools.at(-1) : null;
  const currentTool = active
    ? { name: active.name, summary: active.summary, elapsedMs: active.startedAt != null ? Math.max(0, now - active.startedAt) : null }
    : null;
  const recentTools = finishedTools
    .slice(-5)
    .reverse()
    .map((x) => ({ name: x.name, summary: x.summary, ok: x.status === 'ok', ms: x.ms }));

  const cPlan = child.plan.items || [];
  const cDone = cPlan.filter((i) => i.status === 'done' || i.status === 'skipped').length;
  const steps = cPlan.length ? { done: cDone, total: cPlan.length, percent: pct(cDone, cPlan.length) } : null;

  let livePhase = 'starting';
  if (b.status === 'done') livePhase = 'done';
  else if (b.status === 'failed') livePhase = 'failed';
  else if (currentTool) livePhase = 'tool';
  else if (child.session.phase === 'idle' && requests > 0) livePhase = 'finishing';
  else if (requests > 0) livePhase = 'thinking';

  let activityLine = '';
  if (b.status === 'running' && currentTool) {
    activityLine = currentTool.summary ? `${currentTool.name}: ${currentTool.summary}` : currentTool.name;
  } else if (child.plan.focus) {
    activityLine = child.plan.focus;
  } else if (child.summary?.lastOutcome) {
    activityLine = child.summary.lastOutcome;
  } else {
    activityLine = b.note || b.task || '';
  }

  return {
    childSession: b.childSession || child.session.id || '',
    model,
    shortModel,
    contextTokens,
    contextWindow,
    contextPercent,
    totalTokens,
    requests,
    toolCount: child.tools.total,
    toolErrors: child.tools.errors,
    currentTool,
    recentTools,
    focus: child.plan.focus || '',
    steps,
    lastOutcome: child.summary?.lastOutcome || '',
    livePhase,
    activityLine,
  };
}

const BOARD_TO_PLAN = {
  done: 'done',
  doing: 'running',
  review: 'running',
  blocked: 'failed',
  todo: 'pending',
};
const GENERIC_BOARD_ROLES = new Set(['', 'director', 'worker', 'subagent', 'bot']);

function matchBoardCard(bot, derived, tasks) {
  if (!tasks.length) return null;
  const textPool = [bot.task, bot.note, derived.lastOutcome, derived.focus, bot.role]
    .filter(Boolean)
    .join(' ');
  const idMatch = /\b(T\d+)\b/.exec(textPool);
  if (idMatch) {
    const exact = tasks.find((t) => t.id === idMatch[1]);
    if (exact) return exact;
  }
  const roleLow = String(bot.role || '').trim().toLowerCase();
  if (roleLow && !GENERIC_BOARD_ROLES.has(roleLow)) {
    const byOwner = tasks.find((t) => {
      const o = String(t.owner || '').trim().toLowerCase();
      const r = String(t.role || '').trim().toLowerCase();
      return (o && !GENERIC_BOARD_ROLES.has(o) && (o === roleLow || o.includes(roleLow) || roleLow.includes(o)))
        || (r && !GENERIC_BOARD_ROLES.has(r) && (r === roleLow || r.includes(roleLow) || roleLow.includes(r)));
    });
    if (byOwner) return byOwner;
  }
  return null;
}

const PLAN_TO_SUBTASK = {
  done: 'done',
  skipped: 'skipped',
  running: 'doing',
  failed: 'failed',
  pending: 'todo',
};

export function stripDuplicateTaskPrefix(id, title) {
  const raw = String(title || '').trim();
  const safeId = String(id || '').trim();
  if (!safeId || !raw) return raw;
  const escaped = safeId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const cleaned = raw.replace(new RegExp(`^${escaped}(?:\\s*[:\\uFF1A\\-\\u2014]+\\s*|\\s+)`, 'i'), '').trim();
  return cleaned || raw;
}

export function classifyBotLayer(bot) {
  const pool = `${String(bot?.role || '')} ${String(bot?.type || '')}`;
  if (/review|audit|qa|verify|accept/i.test(pool)) return 3;
  if (/router|skill|plan|specialist|architect|coord/i.test(pool)) return 1;
  return 2;
}

function enrichBotsForGraph(bots, boardTasks) {
  const botIdSet = new Set(bots.map((b) => b.id));
  const taskOwnerBotId = new Map();
  for (const b of bots) {
    if (b.boardTaskId && !taskOwnerBotId.has(b.boardTaskId)) {
      taskOwnerBotId.set(b.boardTaskId, b.id);
    }
  }
  const boardTaskById = new Map((boardTasks || []).map((t) => [t.id, t]));
  const layerById = new Map(bots.map((b) => [b.id, classifyBotLayer(b)]));
  const layer1Ids = bots.filter((b) => layerById.get(b.id) === 1).map((b) => b.id);
  const layer2Ids = bots.filter((b) => layerById.get(b.id) === 2).map((b) => b.id);

  const waitingPhrase = /\b(?:awaiting|waiting\s+for|needs?)\s+(?:user|human|approval|input|confirm(?:ation)?)\b|等你处理|等待人工|待人工|人工确认/i;
  const candidateParents = new Map();
  for (const b of bots) {
    if (b.parentBotId && b.parentBotId !== b.id && botIdSet.has(b.parentBotId)) {
      candidateParents.set(b.id, b.parentBotId);
    }
  }
  const createsParentCycle = (childId, parentId) => {
    const visited = new Set([childId]);
    let cur = parentId;
    while (cur && cur !== '__director__') {
      if (visited.has(cur)) return true;
      visited.add(cur);
      cur = candidateParents.get(cur) || '';
    }
    return false;
  };

  return bots.map((b) => {
    const graphLayer = layerById.get(b.id) || 2;
    const isTerminal = b.status === 'done' || b.status === 'failed';
    const waitingUser = !isTerminal && Boolean(
      b.boardTaskStatus === 'blocked'
      || waitingPhrase.test(`${String(b.note || '')} ${String(b.livePhase || '')}`),
    );
    let parentBotIds = [];
    if (b.parentBotId && b.parentBotId !== b.id && botIdSet.has(b.parentBotId) && !createsParentCycle(b.id, b.parentBotId)) {
      parentBotIds = [b.parentBotId];
    } else if (b.boardTaskId && Array.isArray(boardTaskById.get(b.boardTaskId)?.deps) && boardTaskById.get(b.boardTaskId).deps.length > 0) {
      const seen = new Set();
      for (const depId of boardTaskById.get(b.boardTaskId).deps) {
        const upId = taskOwnerBotId.get(depId);
        if (upId && upId !== b.id && !seen.has(upId) && !createsParentCycle(b.id, upId)) {
          seen.add(upId);
          parentBotIds.push(upId);
        }
      }
    }
    if (parentBotIds.length === 0) {
      if (graphLayer === 3 && layer2Ids.length > 0) parentBotIds = layer2Ids.slice(0, 4);
      else if (graphLayer === 2 && !b.external && layer1Ids.length > 0) parentBotIds = [layer1Ids[0]];
      else parentBotIds = ['__director__'];
    }
    return {
      ...b,
      graphLayer,
      parentBotIds,
      waitingUser,
    };
  });
}

function deriveBoardTasks(boardTasks, bots, childStates) {
  if (!boardTasks.length) return { tasks: [], summary: { total: 0, done: 0, running: 0, failed: 0, todo: 0, percent: 0 } };
  const botByTaskId = new Map();
  for (const b of bots) {
    if (b.boardTaskId && !botByTaskId.has(b.boardTaskId)) {
      botByTaskId.set(b.boardTaskId, b);
    }
  }
  const statusById = new Map(boardTasks.map((t) => [t.id, t.status]));
  const tasks = boardTasks.map((t) => {
    const displayTitle = stripDuplicateTaskPrefix(t.id, t.title);
    const matchedBot = botByTaskId.get(t.id) || null;
    const child = matchedBot?.childSession && childStates ? childStates.get(matchedBot.childSession) : null;

    let subtaskSource = 'none';
    let subtasks = [];

    if (Array.isArray(t.subtasks) && t.subtasks.length > 0) {
      subtaskSource = 'board';
      subtasks = t.subtasks.map((st, idx) => ({
        id: st.id || `S${idx + 1}`,
        title: st.title,
        status: st.status || 'todo',
        detail: '',
        ms: null,
      }));
    } else if (child?.plan?.items?.length > 0) {
      subtaskSource = 'bot-plan';
      subtasks = child.plan.items.slice(0, 20).map((it, idx) => ({
        id: `P${idx + 1}`,
        title: it.title,
        status: PLAN_TO_SUBTASK[it.status] || 'todo',
        detail: '',
        ms: null,
      }));
    } else if (matchedBot && (matchedBot.currentTool || (matchedBot.recentTools && matchedBot.recentTools.length > 0))) {
      subtaskSource = 'bot-tools';
      const recentChron = [...(matchedBot.recentTools || [])].reverse();
      recentChron.forEach((rt, idx) => {
        subtasks.push({
          id: `L${idx + 1}`,
          title: rt.name,
          status: rt.ok ? 'done' : 'failed',
          detail: rt.summary || '',
          ms: rt.ms ?? null,
        });
      });
      if (matchedBot.currentTool) {
        subtasks.push({
          id: `L${subtasks.length + 1}`,
          title: matchedBot.currentTool.name,
          status: 'doing',
          detail: matchedBot.currentTool.summary || '',
          ms: matchedBot.currentTool.elapsedMs ?? null,
        });
      }
    } else {
      const derived = [];
      const waitingDeps = (t.deps || []).filter((d) => statusById.get(d) !== 'done');
      if (waitingDeps.length > 0) {
        derived.push({ id: 'D1', title: `等待 ${waitingDeps.join(', ')}`, status: 'todo', detail: '', ms: null });
      }
      if (Array.isArray(t.notes)) {
        t.notes.forEach((n, idx) => {
          derived.push({ id: `N${idx + 1}`, title: n, status: t.status === 'done' ? 'done' : 'doing', detail: '', ms: null });
        });
      }
      if (t.doneWhen) {
        derived.push({ id: 'W1', title: `验收: ${t.doneWhen}`, status: t.status === 'done' ? 'done' : 'todo', detail: '', ms: null });
      }
      if (derived.length > 0) {
        subtaskSource = 'notes';
        subtasks = derived;
      }
    }

    const sDone = subtasks.filter((s) => s.status === 'done' || s.status === 'skipped').length;
    const sRun = subtasks.filter((s) => s.status === 'doing').length;
    const sFail = subtasks.filter((s) => s.status === 'failed').length;
    const sTotal = subtasks.length;
    const percent = sTotal > 0 ? pct(sDone, sTotal) : (t.status === 'done' ? 100 : 0);

    return {
      ...t,
      displayTitle,
      subtaskSource,
      subtasks,
      progress: { done: sDone, running: sRun, failed: sFail, total: sTotal, percent },
      bot: matchedBot ? {
        id: matchedBot.id,
        role: matchedBot.role,
        shortModel: matchedBot.shortModel || '',
        contextPercent: matchedBot.contextPercent ?? null,
        livePhase: matchedBot.livePhase || '',
      } : null,
    };
  });

  const done = tasks.filter((x) => x.status === 'done').length;
  const running = tasks.filter((x) => x.status === 'doing' || x.status === 'review').length;
  const failed = tasks.filter((x) => x.status === 'blocked').length;
  const todo = tasks.length - done - running - failed;
  return {
    tasks,
    summary: {
      total: tasks.length,
      done,
      running,
      failed,
      todo,
      percent: pct(done, tasks.length),
    },
  };
}

export function buildSnapshot(state, { now = Date.now(), extras = {}, staleAfterMs = 180_000 } = {}) {
  const boardTasks = state.board.tasks || [];
  let items = state.plan.items;
  let focus = state.plan.focus;
  if (items.length === 0 && boardTasks.length > 0) {
    items = boardTasks.map((t) => ({
      title: `${t.id} ${stripDuplicateTaskPrefix(t.id, t.title)}`,
      status: BOARD_TO_PLAN[t.status] || 'pending',
    }));
    if (!focus) {
      const activeTitles = boardTasks
        .filter((t) => t.status === 'doing' || t.status === 'review')
        .slice(0, 2)
        .map((t) => `${t.id} ${stripDuplicateTaskPrefix(t.id, t.title)}`);
      focus = activeTitles.length ? activeTitles.join(' · ') : state.board.goal || '';
    }
  }
  const count = (st) => items.filter((i) => i.status === st).length;
  const done = count('done') + count('skipped');
  const s = state.session;
  const idleFor = s.lastActivityAt != null ? Math.max(0, now - s.lastActivityAt) : null;
  let phase = s.phase;
  if (phase === 'running' && idleFor != null && idleFor > staleAfterMs) phase = 'stale';

  const toolsAll = state.tools.order.map((id) => state.tools.byId.get(id)).filter(Boolean);
  const visible = toolsAll.filter((x) => !x.quiet);
  const running = visible
    .filter((x) => x.status === 'running')
    .map((x) => ({ id: x.id, name: x.name, summary: x.summary, bot: x.bot, elapsedMs: x.startedAt != null ? Math.max(0, now - x.startedAt) : null }));
  const recentWithAt = visible
    .filter((x) => x.status !== 'running')
    .map((x) => ({ id: x.id, name: x.name, summary: x.summary, bot: x.bot, ok: x.status === 'ok', ms: x.ms, at: x.endedAt ?? x.startedAt ?? 0 }));
  const mergedCounts = { ...state.tools.counts };
  let mergedToolTotal = state.tools.total;
  let mergedToolErrors = state.tools.errors;

  const childStates = extras.childStates;
  let botRev = 0;
  let childLatestAt = 0;
  let bots = [...state.bots.values()]
    .map((b) => {
      const child = b.childSession && childStates ? childStates.get(b.childSession) : null;
      if (child) {
        botRev += child.rev || 0;
        const cAt = child.session?.lastActivityAt ?? 0;
        if (cAt > childLatestAt) childLatestAt = cAt;
        const botLabel = b.role || b.id;
        mergedToolTotal += child.tools.total || 0;
        mergedToolErrors += child.tools.errors || 0;
        for (const [k, v] of Object.entries(child.tools.counts || {})) {
          mergedCounts[k] = (mergedCounts[k] || 0) + v;
        }
        const cTools = child.tools.order.map((tid) => child.tools.byId.get(tid)).filter((x) => x && !x.quiet);
        for (const x of cTools) {
          if (x.status === 'running') {
            running.push({
              id: `${b.id}:${x.id}`,
              name: x.name,
              summary: x.summary,
              bot: botLabel,
              elapsedMs: x.startedAt != null ? Math.max(0, now - x.startedAt) : null,
            });
          } else {
            recentWithAt.push({
              id: `${b.id}:${x.id}`,
              name: x.name,
              summary: x.summary,
              bot: botLabel,
              ok: x.status === 'ok',
              ms: x.ms,
              at: x.endedAt ?? x.startedAt ?? 0,
            });
          }
        }
      }
      const derived = deriveBotTelemetry(b, child, now);
      const card = matchBoardCard(b, derived, boardTasks);
      return {
        id: b.id,
        parentBotId: b.parentBotId || '',
        role: b.role,
        type: b.type,
        tier: b.tier || card?.tier || '',
        task: b.task || (card ? `${card.id}: ${card.title}` : ''),
        external: b.external,
        status: b.status,
        runSeq: b.runSeq || 1,
        note: b.note,
        startedAt: b.startedAt,
        durationMs: b.startedAt != null ? Math.max(0, (b.endedAt ?? now) - b.startedAt) : null,
        ...(card ? { boardTaskId: card.id, boardTaskStatus: card.status } : {}),
        ...derived,
        activityLine: derived.activityLine || (card ? `${card.id}: ${card.title}` : ''),
      };
    });

  if (bots.length === 0 && boardTasks.length > 0) {
    for (const t of boardTasks) {
      if (t.status === 'todo') continue;
      const label = String(t.owner || t.role || '').trim();
      if (!label || label.toLowerCase() === 'director') continue;
      const mappedStatus = t.status === 'done' ? 'done' : t.status === 'blocked' ? 'failed' : 'running';
      const mappedPhase = t.status === 'done' ? 'done' : t.status === 'blocked' ? 'failed' : 'thinking';
      bots.push({
        id: `board-${t.id}`,
        role: label,
        type: t.role || 'worker',
        tier: t.tier || '',
        task: `${t.id}: ${t.title}`,
        external: false,
        status: mappedStatus,
        runSeq: state.turnSeq || 1,
        note: '',
        startedAt: state.board.updatedAt,
        durationMs: state.board.updatedAt != null ? Math.max(0, now - state.board.updatedAt) : null,
        boardTaskId: t.id,
        boardTaskStatus: t.status,
        childSession: '',
        model: '',
        shortModel: '',
        contextTokens: 0,
        contextWindow: null,
        contextPercent: null,
        totalTokens: 0,
        requests: 0,
        toolCount: 0,
        toolErrors: 0,
        currentTool: null,
        recentTools: [],
        focus: '',
        steps: null,
        lastOutcome: '',
        livePhase: mappedPhase,
        activityLine: `${t.id}: ${t.title}`,
      });
    }
  }

  bots.sort((a, b) => (a.status === 'running' ? -1 : 1) - (b.status === 'running' ? -1 : 1) || (b.startedAt ?? 0) - (a.startedAt ?? 0));
  bots = enrichBotsForGraph(bots, boardTasks);

  const activeRunSeqs = bots
    .filter((b) => b.status === 'running' || b.waitingUser)
    .map((b) => b.runSeq || 1);
  const maxBotRun = bots.reduce((mx, b) => Math.max(mx, b.runSeq || 1), 0);
  const currentRunSeq = activeRunSeqs.length
    ? Math.max(...activeRunSeqs)
    : Math.max(state.turnSeq || 0, maxBotRun || 0, 1);
  bots = bots.map((b) => ({
    ...b,
    runSeq: b.runSeq || 1,
    isCurrentRun: (b.runSeq || 1) === currentRunSeq,
  }));

  const recent = recentWithAt
    .sort((a, b) => (b.at || 0) - (a.at || 0))
    .slice(0, 25);
  const top = Object.entries(mergedCounts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, n]) => ({ name, count: n }));

  const bDone = bots.filter((b) => b.status === 'done').length;
  const bFailed = bots.filter((b) => b.status === 'failed').length;
  const bRunning = bots.filter((b) => b.status === 'running' && !b.waitingUser).length;
  const bWaiting = bots.filter((b) => b.waitingUser).length;
  const bActive = bRunning + bWaiting;
  const curBots = bots.filter((b) => b.isCurrentRun);
  const cDone = curBots.filter((b) => b.status === 'done').length;
  const cFailed = curBots.filter((b) => b.status === 'failed').length;
  const cRunning = curBots.filter((b) => b.status === 'running' && !b.waitingUser).length;
  const cWaiting = curBots.filter((b) => b.waitingUser).length;
  const botSummary = {
    total: bots.length,
    running: bRunning,
    waiting: bWaiting,
    done: bDone,
    failed: bFailed,
    percent: pct(bDone + bFailed, bots.length),
    toolCount: bots.reduce((n, b) => n + (b.toolCount || 0), 0),
    toolErrors: bots.reduce((n, b) => n + (b.toolErrors || 0), 0),
    totalTokens: bots.reduce((n, b) => n + (b.totalTokens || 0), 0),
    requests: bots.reduce((n, b) => n + (b.requests || 0), 0),
    currentRun: {
      seq: currentRunSeq,
      total: curBots.length,
      running: cRunning,
      waiting: cWaiting,
      done: cDone,
      failed: cFailed,
      percent: pct(cDone + cFailed, curBots.length),
      toolCount: curBots.reduce((n, b) => n + (b.toolCount || 0), 0),
      toolErrors: curBots.reduce((n, b) => n + (b.toolErrors || 0), 0),
      totalTokens: curBots.reduce((n, b) => n + (b.totalTokens || 0), 0),
    },
  };

  // Prevent false 'idle'/'stale' when sub-bots are actively running or recently active
  const effLastActivityAt = Math.max(s.lastActivityAt || 0, childLatestAt || 0) || null;
  const effIdleFor = effLastActivityAt != null ? Math.max(0, now - effLastActivityAt) : null;
  if (bActive > 0) {
    if (effIdleFor != null && effIdleFor > staleAfterMs) phase = 'stale';
    else phase = 'running';
  }

  const boardDerived = deriveBoardTasks(boardTasks, bots, childStates);

  // Build real-data-only tokens telemetry snapshot
  const pricingCfg = extras.pricingCfg || null;
  const tel = state.telemetry || { recentCalls: [], compactions: 0, injects: 0, prunes: 0, quota: null };
  const mainModel = state.usage.lastModel || s.model || '';
  const mainCtxUsed = state.usage.lastContextTokens || 0;
  const mainCtxMax = s.contextWindows?.[mainModel] || (mainModel === s.model && s.contextWindow) || estimateContextWindow(mainModel);
  const mainCtxPct = mainCtxUsed > 0 && mainCtxMax > 0
    ? Math.min(100, Number(((mainCtxUsed / mainCtxMax) * 100).toFixed(1)))
    : 0;
  const ctxLevel = mainCtxPct >= 88 ? 'crit' : (mainCtxPct >= 75 ? 'warn' : 'ok');

  let aggInput = state.usage.input || 0;
  let aggCacheRead = state.usage.cacheRead || 0;
  let aggOutput = state.usage.output || 0;
  let aggRequests = state.usage.requests || 0;
  const mainTokens = aggInput + aggCacheRead + aggOutput;
  let subTokens = 0;

  const mainCostUsd = estimateModelsCostUsd(
    state.usage.models,
    pricingCfg,
    { model: mainModel, input: state.usage.input, cacheRead: state.usage.cacheRead, output: state.usage.output },
  );
  const inferExecMode = ({ role = '', type = '', planReqs = 0, execReqs = 0, reviewReqs = 0, lastMode = '', isMain = false } = {}) => {
    const label = `${role} ${type}`;
    if (reviewReqs > 0 || /review|audit|\bqa\b/i.test(label)) return 'review';
    if (planReqs > 0 && planReqs >= execReqs) return 'plan';
    if (execReqs > 0) return 'exec';
    if (lastMode === 'plan' || lastMode === 'exec' || lastMode === 'review') return lastMode;
    if (isMain || /router|director|plan|orchestrator/i.test(label)) return 'plan';
    return 'exec';
  };
  const modelMap = state.usage.models || {};
  let mainPlanReqs = 0;
  let mainExecReqs = 0;
  let mainReviewReqs = 0;
  for (const mv of Object.values(modelMap)) {
    mainPlanReqs += mv.planReqs || 0;
    mainExecReqs += mv.execReqs || 0;
    mainReviewReqs += mv.reviewReqs || 0;
  }
  const mainMode = inferExecMode({
    role: 'Director',
    planReqs: mainPlanReqs,
    execReqs: mainExecReqs,
    reviewReqs: mainReviewReqs,
    isMain: true,
  });
  const calcSavedPct = (rowModel, rowUsage, rowCostUsd, refModel) => {
    if (!refModel || !rowModel || rowModel === refModel) return null;
    const baseline = estimateCostUsd({ model: refModel, input: rowUsage.input, cacheRead: rowUsage.cacheRead, output: rowUsage.output }, pricingCfg);
    if (baseline <= 0 || rowCostUsd >= baseline) return null;
    const pctVal = Math.round(((baseline - rowCostUsd) / baseline) * 100);
    return pctVal >= 3 ? pctVal : null;
  };
  const mainMaxCtx = Object.values(modelMap).reduce((mx, mv) => Math.max(mx, mv.maxContextTokens || 0), mainCtxUsed);
  const mainModelKeys = Object.keys(modelMap).filter((k) => k && k !== 'unknown');
  const rawFleet = [
    {
      id: '__director__',
      role: 'Director',
      isMain: true,
      mode: mainMode,
      isCurrent: true,
      requests: state.usage.requests || 0,
      model: mainModel,
      models: Object.keys(modelMap),
      shortModel: mainModelKeys.length > 1 ? `${shortModelLabel(mainModel) || mainModel} +${mainModelKeys.length - 1}` : shortModelLabel(mainModel),
      input: state.usage.input || 0,
      cacheRead: state.usage.cacheRead || 0,
      output: state.usage.output || 0,
      tokens: mainTokens,
      ctxUsed: mainMaxCtx,
      ctxMax: mainCtxMax,
      costUsd: mainCostUsd,
      price: resolveModelPrice(mainModel, pricingCfg),
      savedVsMainPct: null,
    },
  ];
  const mergedModels = new Map();
  for (const [mName, mv] of Object.entries(modelMap)) {
    mergedModels.set(mName, {
      model: mName,
      requests: mv.requests || 0,
      input: mv.input || 0,
      cacheRead: mv.cacheRead || 0,
      output: mv.output || 0,
      ctxUsed: mv.lastContextTokens || 0,
      ctxPeak: mv.maxContextTokens || mv.lastContextTokens || 0,
      ctxMax: s.contextWindows?.[mName] || (mName === s.model && s.contextWindow) || estimateContextWindow(mName),
      planReqs: mv.planReqs || 0,
      execReqs: mv.execReqs || 0,
      reviewReqs: mv.reviewReqs || 0,
      lastMode: mv.lastMode || '',
      isMainSource: true,
      roleHint: 'Director',
      typeHint: '',
    });
  }
  const seenChild = new Set();
  for (const b of bots) {
    if (!b.childSession || seenChild.has(b.childSession)) continue;
    const child = childStates ? childStates.get(b.childSession) : null;
    if (!child || !child.usage) continue;
    seenChild.add(b.childSession);
    const cu = child.usage;
    const cIn = cu.input || 0;
    const cCr = cu.cacheRead || 0;
    const cOut = cu.output || 0;
    const cTok = cIn + cCr + cOut;
    if (cTok <= 0 && !(cu.requests > 0)) continue;
    aggInput += cIn;
    aggCacheRead += cCr;
    aggOutput += cOut;
    aggRequests += cu.requests || 0;
    subTokens += cTok;
    const cModel = cu.lastModel || child.session.model || b.model || '';
    const cCostUsd = estimateModelsCostUsd(
      cu.models,
      pricingCfg,
      { model: cModel, input: cIn, cacheRead: cCr, output: cOut },
    );
    const cCtxMax = child.session.contextWindows?.[cModel] || (cModel === child.session.model && child.session.contextWindow) || estimateContextWindow(cModel);
    const cMode = inferExecMode({ role: b.role, type: b.type, isMain: false });
    rawFleet.push({
      id: b.id,
      role: b.role || 'subagent',
      isMain: false,
      mode: cMode,
      isCurrent: b.status === 'running',
      requests: cu.requests || 0,
      model: cModel,
      shortModel: shortModelLabel(cModel),
      input: cIn,
      cacheRead: cCr,
      output: cOut,
      tokens: cTok,
      ctxUsed: cu.lastContextTokens || 0,
      ctxMax: cCtxMax,
      costUsd: cCostUsd,
      price: resolveModelPrice(cModel, pricingCfg),
      savedVsMainPct: calcSavedPct(cModel, { input: cIn, cacheRead: cCr, output: cOut }, cCostUsd, mainModel),
    });
    const childModelEntries = cu.models && Object.keys(cu.models).length
      ? Object.entries(cu.models)
      : (cTok > 0 ? [[cModel || 'unknown', { requests: cu.requests || 0, input: cIn, cacheRead: cCr, output: cOut, lastContextTokens: cu.lastContextTokens || 0, maxContextTokens: cu.lastContextTokens || 0 }]] : []);
    for (const [cmName, cmv] of childModelEntries) {
      const existingM = mergedModels.get(cmName);
      const cmLast = cmv.lastContextTokens || 0;
      const cmPeak = cmv.maxContextTokens || cmLast;
      if (existingM) {
        existingM.requests += cmv.requests || 0;
        existingM.input += cmv.input || 0;
        existingM.cacheRead += cmv.cacheRead || 0;
        existingM.output += cmv.output || 0;
        existingM.ctxPeak = Math.max(existingM.ctxPeak || 0, cmPeak);
        if (cMode === 'review') existingM.reviewReqs += cmv.requests || 0;
        else if (cMode === 'plan') existingM.planReqs += cmv.requests || 0;
        else existingM.execReqs += cmv.requests || 0;
      } else {
        mergedModels.set(cmName, {
          model: cmName,
          requests: cmv.requests || 0,
          input: cmv.input || 0,
          cacheRead: cmv.cacheRead || 0,
          output: cmv.output || 0,
          ctxUsed: cmLast,
          ctxPeak: cmPeak,
          ctxMax: child.session.contextWindows?.[cmName] || (cmName === child.session.model && child.session.contextWindow) || estimateContextWindow(cmName),
          planReqs: cMode === 'plan' ? (cmv.requests || 0) : 0,
          execReqs: cMode === 'exec' ? (cmv.requests || 0) : 0,
          reviewReqs: cMode === 'review' ? (cmv.requests || 0) : 0,
          lastMode: cMode,
          isMainSource: false,
          roleHint: b.role || '',
          typeHint: b.type || '',
        });
      }
    }
  }
  const refPlanEntry = [...mergedModels.values()]
    .filter((mv) => mv.planReqs > 0 || mv.isMainSource)
    .sort((a, b) => (b.input + b.cacheRead + b.output) - (a.input + a.cacheRead + a.output))[0];
  const refPlanModel = refPlanEntry?.model || mainModel;
  const modelsList = [...mergedModels.values()].map((mv) => {
    const mTok = mv.input + mv.cacheRead + mv.output;
    const mCost = estimateCostUsd({ model: mv.model, input: mv.input, cacheRead: mv.cacheRead, output: mv.output }, pricingCfg);
    const mMode = inferExecMode({
      role: mv.roleHint,
      type: mv.typeHint,
      planReqs: mv.planReqs,
      execReqs: mv.execReqs,
      reviewReqs: mv.reviewReqs,
      lastMode: mv.lastMode,
      isMain: mv.isMainSource && mv.planReqs === 0 && mv.execReqs === 0 && mv.reviewReqs === 0,
    });
    return {
      id: `m-${mv.model}`,
      model: mv.model,
      shortModel: shortModelLabel(mv.model) || mv.model,
      mode: mMode,
      isCurrent: mv.model === mainModel,
      requests: mv.requests,
      ctxUsed: mv.ctxUsed,
      ctxPeak: mv.ctxPeak,
      ctxMax: mv.ctxMax,
      input: mv.input,
      cacheRead: mv.cacheRead,
      output: mv.output,
      tokens: mTok,
      costUsd: mCost,
      price: resolveModelPrice(mv.model, pricingCfg),
      savedVsMainPct: calcSavedPct(mv.model, mv, mCost, refPlanModel),
    };
  }).sort((a, b) => (b.isCurrent ? 1 : 0) - (a.isCurrent ? 1 : 0) || b.tokens - a.tokens);

  const aggTotal = aggInput + aggCacheRead + aggOutput;
  const aggPrompt = aggInput + aggCacheRead;
  const totalCostUsd = rawFleet.reduce((acc, r) => acc + r.costUsd, 0);
  const fleet = rawFleet.map((r) => ({
    ...r,
    sharePct: aggTotal > 0 ? Math.round((r.tokens / aggTotal) * 100) : 0,
  }));
  const recentCalls = Array.isArray(tel.recentCalls) ? tel.recentCalls : [];
  const cacheDropCount = recentCalls.filter((c) => (c.input + c.cacheRead) > 0 && c.cacheHitPct < 50).length;
  const savings = estimateModelSavings({ fleet, mainModel, totalCostUsd }, pricingCfg);

  return {
    v: 1,
    generatedAt: now,
    rev: state.rev,
    botRev,
    appearanceRev: extras.appearanceRev || '',
    session: {
      id: s.id,
      host: s.host || extras.hostScope || '',
      hostScope: extras.hostScope || s.host || '',
      title: s.title,
      model: s.model,
      workspace: s.workspace,
      phase,
      startedAt: s.startedAt,
      lastActivityAt: effLastActivityAt,
      idleForMs: effIdleFor,
    },
    progress: {
      total: items.length,
      done,
      running: count('running'),
      failed: count('failed'),
      percent: pct(done, items.length),
      focus,
      items,
    },
    bots,
    botSummary,
    tools: {
      total: mergedToolTotal,
      errors: mergedToolErrors,
      running,
      recent,
      top,
    },
    skills: {
      used: [...state.skills.values()].sort((a, b) => b.uses - a.uses).slice(0, 12),
      catalogCount: extras.catalogCount ?? null,
    },
    tokens: {
      context: {
        used: mainCtxUsed,
        max: mainCtxMax,
        percent: mainCtxPct,
        level: ctxLevel,
        model: mainModel,
        shortModel: shortModelLabel(mainModel),
        lastInput: state.usage.lastInput || 0,
        lastCacheRead: state.usage.lastCacheRead || 0,
        lastOutput: state.usage.lastOutput || 0,
        turns: state.summary?.userTurns || 0,
        compactions: tel.compactions || 0,
        injects: tel.injects || 0,
        prunes: tel.prunes || 0,
        sources: {
          turns: state.summary?.userTurns || 0,
          skills: state.skills.size,
          memRead: state.memoryActivity.readFiles.size,
          bots: bots.length,
          tools: mergedToolTotal,
        },
      },
      breakdown: {
        total: aggTotal,
        cacheRead: aggCacheRead,
        input: aggInput,
        output: aggOutput,
        cacheHitPct: aggPrompt > 0 ? Number(((aggCacheRead / aggPrompt) * 100).toFixed(1)) : 0,
        requests: aggRequests,
        mainTokens,
        subTokens,
      },
      recent: recentCalls,
      cacheDropCount,
      models: modelsList,
      fleet,
      totalCostUsd,
      usdToCny: pricingCfg?.usdToCny || DEFAULT_USD_TO_CNY,
      savings,
      quota: tel.quota || null,
      ledger: extras.ledger || null,
    },
    memory: extras.memory
      ? {
          ...extras.memory,
          sessionInjected: state.memoryActivity.injected,
          sessionReferenced: state.memoryActivity.readFiles.size,
          sessionCaptured: extras.sessionCaptured ?? 0,
        }
      : null,
    board: {
      goal: state.board.goal,
      tasks: boardDerived.tasks,
      summary: boardDerived.summary,
    },
    usage: state.usage,
    notes: state.notes.slice(-5),
  };
}
