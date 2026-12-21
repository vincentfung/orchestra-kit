// Folds a stream of normalized events into one session state, and renders it
// as the JSON snapshot that the dispatch panel consumes.

const RECENT_TOOLS = 200;

export function shortModelLabel(raw = '') {
  const s = String(raw || '').replace(/\s*\([^)]*\)\s*/g, ' ').replace(/\s+/g, ' ').trim();
  if (!s) return '';
  if (/gemini[\s-]*4[\s-]*hydrogen/i.test(s)) return 'Hydrogen';
  if (/gemini[\s-]*4[\s-]*neon/i.test(s)) return 'Neon';
  if (/gemini[\s-]*4[\s-]*carbon/i.test(s)) return 'Carbon';
  if (/gemini[\s-]*4[\s-]*argon/i.test(s)) return 'Argon';
  const gm = /gemini[\s-]*(\d+(?:\.\d+)?)[\s-]+([a-z0-9]+)/i.exec(s);
  if (gm) {
    const tier = gm[2].charAt(0).toUpperCase() + gm[2].slice(1).toLowerCase();
    return `${gm[1]} ${tier}`;
  }
  const cm = /claude[\s-]*(opus|sonnet|haiku)(?:[\s-]+(\d+)(?:[.-](\d+))?)?/i.exec(s);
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
  return 200_000;
}

export function createState(sessionId = 'default') {
  return {
    rev: 0,
    session: {
      id: sessionId,
      host: '',
      title: '',
      model: '',
      workspace: '',
      startedAt: null,
      lastActivityAt: null,
      phase: 'idle',
    },
    plan: { items: [], focus: '', updatedAt: null },
    tools: { byId: new Map(), order: [], counts: {}, total: 0, errors: 0 },
    bots: new Map(),
    skills: new Map(),
    usage: { input: 0, cacheRead: 0, output: 0, requests: 0, models: {}, lastContextTokens: 0, lastModel: '' },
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
      if (ev.model) s.model = ev.model;
      if (ev.workspace) s.workspace = ev.workspace;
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
        role: ev.role || ev.type || 'bot',
        type: ev.type,
        tier: ev.tier,
        task: ev.task,
        external: ev.external === true,
        childSession: ev.childSession || '',
        status: 'running',
        startedAt: t,
        endedAt: null,
        note: '',
      });
      break;
    case 'bot.link': {
      const bot = state.bots.get(ev.id);
      if (bot && ev.childSession) bot.childSession = ev.childSession;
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
      u.lastContextTokens = ev.input + ev.cacheRead + ev.output;
      if (ev.model) {
        u.lastModel = ev.model;
        const m = (u.models[ev.model] ||= { requests: 0, input: 0, cacheRead: 0, output: 0 });
        m.requests += 1;
        m.input += ev.input;
        m.cacheRead += ev.cacheRead;
        m.output += ev.output;
      }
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
      livePhase,
      activityLine: b.note || b.task || '',
    };
  }

  const model = child.usage.lastModel || child.session.model || '';
  const shortModel = shortModelLabel(model);
  const contextTokens = child.usage.lastContextTokens || 0;
  const contextWindow = estimateContextWindow(model);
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

export function buildSnapshot(state, { now = Date.now(), extras = {}, staleAfterMs = 180_000 } = {}) {
  const items = state.plan.items;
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
  const recent = visible
    .filter((x) => x.status !== 'running')
    .slice(-25)
    .reverse()
    .map((x) => ({ id: x.id, name: x.name, summary: x.summary, bot: x.bot, ok: x.status === 'ok', ms: x.ms, at: x.endedAt }));
  const top = Object.entries(state.tools.counts)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 8)
    .map(([name, n]) => ({ name, count: n }));

  const childStates = extras.childStates;
  let botRev = 0;
  const bots = [...state.bots.values()]
    .map((b) => {
      const child = b.childSession && childStates ? childStates.get(b.childSession) : null;
      if (child) botRev += child.rev || 0;
      return {
        id: b.id,
        role: b.role,
        type: b.type,
        tier: b.tier,
        task: b.task,
        external: b.external,
        status: b.status,
        note: b.note,
        startedAt: b.startedAt,
        durationMs: b.startedAt != null ? Math.max(0, (b.endedAt ?? now) - b.startedAt) : null,
        ...deriveBotTelemetry(b, child, now),
      };
    })
    .sort((a, b) => (a.status === 'running' ? -1 : 1) - (b.status === 'running' ? -1 : 1) || (b.startedAt ?? 0) - (a.startedAt ?? 0));

  const bDone = bots.filter((b) => b.status === 'done').length;
  const bFailed = bots.filter((b) => b.status === 'failed').length;
  const bRunning = bots.filter((b) => b.status === 'running').length;
  const botSummary = {
    total: bots.length,
    running: bRunning,
    done: bDone,
    failed: bFailed,
    percent: pct(bDone + bFailed, bots.length),
    toolCount: bots.reduce((n, b) => n + (b.toolCount || 0), 0),
    toolErrors: bots.reduce((n, b) => n + (b.toolErrors || 0), 0),
    totalTokens: bots.reduce((n, b) => n + (b.totalTokens || 0), 0),
    requests: bots.reduce((n, b) => n + (b.requests || 0), 0),
  };

  return {
    v: 1,
    generatedAt: now,
    rev: state.rev,
    botRev,
    session: {
      id: s.id,
      host: s.host || extras.hostScope || '',
      hostScope: extras.hostScope || s.host || '',
      title: s.title,
      model: s.model,
      workspace: s.workspace,
      phase,
      startedAt: s.startedAt,
      lastActivityAt: s.lastActivityAt,
      idleForMs: idleFor,
    },
    progress: {
      total: items.length,
      done,
      running: count('running'),
      failed: count('failed'),
      percent: pct(done, items.length),
      focus: state.plan.focus,
      items,
    },
    bots,
    botSummary,
    tools: {
      total: state.tools.total,
      errors: state.tools.errors,
      running,
      recent,
      top,
    },
    skills: {
      used: [...state.skills.values()].sort((a, b) => b.uses - a.uses).slice(0, 12),
      catalogCount: extras.catalogCount ?? null,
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
      tasks: state.board.tasks,
    },
    usage: state.usage,
    notes: state.notes.slice(-5),
  };
}
