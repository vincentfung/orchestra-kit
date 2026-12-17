// Folds a stream of normalized events into one session state, and renders it
// as the JSON snapshot that the dispatch panel consumes.

const RECENT_TOOLS = 200;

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
    usage: { input: 0, cacheRead: 0, output: 0, requests: 0, models: {} },
    board: { goal: '', tasks: [], updatedAt: null },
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
        status: 'running',
        startedAt: t,
        endedAt: null,
        note: '',
      });
      break;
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
      if (ev.model) {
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

  const bots = [...state.bots.values()]
    .map((b) => ({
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
    }))
    .sort((a, b) => (a.status === 'running' ? -1 : 1) - (b.status === 'running' ? -1 : 1) || (b.startedAt ?? 0) - (a.startedAt ?? 0));

  return {
    v: 1,
    generatedAt: now,
    rev: state.rev,
    session: {
      id: s.id,
      host: s.host,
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
    memory: extras.memory ?? null,
    board: {
      goal: state.board.goal,
      tasks: state.board.tasks,
    },
    usage: state.usage,
    notes: state.notes.slice(-5),
  };
}
