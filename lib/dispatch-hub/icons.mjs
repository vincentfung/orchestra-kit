// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
/**
 * Inline 16x16 SVG icon sprite registry and presentation mappers for Orchestra Dispatch.
 * Strictly zero external URLs and CSP-clean (default-src 'none').
 */

export const ICON_CATEGORIES = Object.freeze({
  roles: Object.freeze([
    'role-director',
    'role-specialist',
    'role-worker',
    'role-reviewer',
    'role-liaison',
    'role-external',
  ]),
  tiers: Object.freeze([
    'tier-lite',
    'tier-fast',
    'tier-standard',
    'tier-strong',
  ]),
  statuses: Object.freeze([
    'status-todo',
    'status-running',
    'status-done',
    'status-failed',
    'status-skipped',
  ]),
  sections: Object.freeze([
    'sec-progress',
    'sec-bots',
    'sec-tools',
    'sec-board',
    'sec-skills',
    'sec-memory',
  ]),
  memoryTabs: Object.freeze([
    'mem-session',
    'mem-mine',
    'mem-pending',
  ]),
  brand: Object.freeze([
    'brand-logo',
  ]),
  stats: Object.freeze([
    'stat-total',
    'stat-error',
  ]),
  memoryCategories: Object.freeze([
    'cat-all',
    'cat-user',
    'cat-feedback',
    'cat-project',
    'cat-reference',
  ]),
});

export const MEMORY_CATEGORY_COLORS = Object.freeze({
  all: 'var(--st-accent)',
  user: '#a78bfa',
  feedback: '#f59e0b',
  project: '#14b8a6',
  reference: '#60a5fa',
});

function tierBars(activeCount) {
  const specs = [
    [1, 11, 3],
    [5, 8, 6],
    [9, 5, 9],
    [13, 2, 12],
  ];
  return specs.map(([x, y, h], idx) => {
    const active = idx < activeCount;
    const fill = active ? 'var(--st-accent)' : 'currentColor';
    const opacity = active ? '' : ' fill-opacity="0.24"';
    return `<rect x="${x}" y="${y}" width="2.2" height="${h}" rx="0.7" stroke="none" fill="${fill}"${opacity}/>`;
  }).join('');
}

export const ICONS = Object.freeze({
  // Roles (6)
  'role-director': '<path d="M3 13 L11 5"/><circle cx="12.5" cy="3.5" r="1.5" fill="var(--st-accent)" fill-opacity=".35" stroke="var(--st-accent)"/><path d="M3 13 l-1 1"/>',
  'role-specialist': '<path d="M8 2 L14 7 L8 14 L2 7 Z"/><path d="M2 7 H14"/>',
  'role-worker': '<rect x="2" y="3" width="12" height="10" rx="2"/><path d="M6 6.5 L8.5 8 L6 9.5"/><path d="M9.5 10 H11.5"/>',
  'role-reviewer': '<circle cx="7" cy="7" r="4.5"/><path d="M5.3 7 L6.6 8.3 L9 5.8"/><path d="M10.5 10.5 L14 14"/>',
  'role-liaison': '<circle cx="5" cy="8" r="3"/><circle cx="11" cy="8" r="3"/>',
  'role-external': '<path d="M12 9 V12 a1 1 0 0 1 -1 1 H4 a1 1 0 0 1 -1 -1 V5 a1 1 0 0 1 1 -1 H7"/><path d="M10 2.5 H13.5 V6"/><path d="M13.5 2.5 L8 8"/>',

  // Tiers (4)
  'tier-lite': tierBars(1),
  'tier-fast': tierBars(2),
  'tier-standard': tierBars(3),
  'tier-strong': tierBars(4),

  // Statuses (5) - dual color + shape encoding (status-running inherits currentColor so zero-state statCard renders gray)
  'status-todo': '<circle cx="8" cy="8" r="5.5" stroke-dasharray="2 2.2" stroke="var(--st-muted)"/>',
  'status-running': '<path d="M8 2.5 A5.5 5.5 0 1 1 2.5 8"/>',
  'status-done': '<circle cx="8" cy="8" r="5.5" stroke="var(--st-ok)"/><path d="M5.5 8 L7.3 9.8 L10.8 6.2" stroke="var(--st-ok)"/>',
  'status-failed': '<circle cx="8" cy="8" r="5.5" stroke="var(--st-err)"/><path d="M6 6 L10 10 M10 6 L6 10" stroke="var(--st-err)"/>',
  'status-skipped': '<circle cx="8" cy="8" r="5.5" stroke="var(--st-warn)"/><path d="M5.5 8 H10.5" stroke="var(--st-warn)"/>',

  // Sections (6)
  'sec-progress': '<path d="M3 4 H5 M3 8 H5 M3 12 H5 M7.5 4 H13 M7.5 8 H13 M7.5 12 H13"/>',
  'sec-bots': '<rect x="3" y="5" width="10" height="8" rx="2"/><path d="M8 5 V2.5"/><circle cx="6" cy="9" r=".6"/><circle cx="10" cy="9" r=".6"/>',
  'sec-tools': '<path d="M3 4 L7 8 L3 12 M8.5 12 H13"/>',
  'sec-board': '<rect x="2.5" y="3" width="3" height="10" rx="1"/><rect x="6.5" y="3" width="3" height="6" rx="1"/><rect x="10.5" y="3" width="3" height="8" rx="1"/>',
  'sec-skills': '<path d="M8 2 L9.5 6.5 L14 8 L9.5 9.5 L8 14 L6.5 9.5 L2 8 L6.5 6.5 Z"/>',
  'sec-memory': '<ellipse cx="8" cy="4.5" rx="5" ry="2"/><path d="M3 4.5 V11.5 C3 12.6 5.2 13.5 8 13.5 S13 12.6 13 11.5 V4.5"/>',

  // Memory Tabs (3)
  'mem-session': '<circle cx="8" cy="8" r="5.5"/><path d="M8 5 V8 L10.2 9.5"/>',
  'mem-mine': '<circle cx="8" cy="5.2" r="2.5"/><path d="M3.2 13.2 C3.8 10.6 5.6 9.5 8 9.5 S12.2 10.6 12.8 13.2"/>',
  'mem-pending': '<path d="M3 9 L4.3 4.2 A1 1 0 0 1 5.3 3.5 H10.7 A1 1 0 0 1 11.7 4.2 L13 9"/><path d="M3 9 H5.8 L6.8 10.5 H9.2 L10.2 9 H13 V12.2 A1 1 0 0 1 12 13 H4 A1 1 0 0 1 3 12.2 Z"/>',

  // Brand (1) - aligned with assets/logo.svg 3-node triangle mark
  'brand-logo': '<path d="M8 4 L4 12 L12 12 Z"/><circle cx="8" cy="4" r="1.7" fill="var(--st-accent)" stroke="none"/><circle cx="4" cy="12" r="1.7" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.7" fill="currentColor" stroke="none"/>',

  // Stat cards (2) - plus status-running reused for active tools
  'stat-total': '<path d="M12 3 H4 L8.5 8 L4 13 H12"/>',
  'stat-error': '<path d="M8 2.5 L14 13 H2 Z"/><path d="M8 6.5 V9.5"/><circle cx="8" cy="11.3" r=".5" fill="currentColor" stroke="none"/>',

  // Memory category filter icons (5)
  'cat-all': '<rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1"/><rect x="2.5" y="9" width="4.5" height="4.5" rx="1"/><rect x="9" y="9" width="4.5" height="4.5" rx="1"/>',
  'cat-user': '<path d="M2 4 H14 M2 8 H14 M2 12 H14"/><circle cx="5.5" cy="4" r="1.4" fill="var(--st-bg)"/><circle cx="10.5" cy="8" r="1.4" fill="var(--st-bg)"/><circle cx="6.5" cy="12" r="1.4" fill="var(--st-bg)"/>',
  'cat-feedback': '<path d="M2.5 3 H13.5 V10.5 H7 L4 13 V10.5 H2.5 Z"/>',
  'cat-project': '<path d="M2 4.5 V12.5 H14 V6 H8 L6.8 4.5 Z"/>',
  'cat-reference': '<path d="M4 2.5 H12 V13.5 L8 10.8 L4 13.5 Z"/>',
});

export const ICON_NAMES = Object.freeze(Object.keys(ICONS));

export const ICON_RULES = Object.freeze({
  validNames: ICON_NAMES,
  roleDefault: 'role-worker',
  rolePatterns: Object.freeze([
    Object.freeze({ icon: 'role-director', match: Object.freeze(['director', 'coordinator', 'orchestrator', 'lead']) }),
    Object.freeze({ icon: 'role-specialist', match: Object.freeze(['specialist', 'router']) }),
    Object.freeze({ icon: 'role-reviewer', match: Object.freeze(['reviewer', 'auditor']) }),
    Object.freeze({ icon: 'role-liaison', match: Object.freeze(['liaison']) }),
    Object.freeze({ icon: 'role-external', match: Object.freeze(['external']) }),
  ]),
  tierDefault: 'tier-standard',
  tierMap: Object.freeze({
    lite: 'tier-lite',
    flash_lite: 'tier-lite',
    low: 'tier-lite',
    haiku: 'tier-lite',
    fast: 'tier-fast',
    flash: 'tier-fast',
    mini: 'tier-fast',
    strong: 'tier-strong',
    pro: 'tier-strong',
    opus: 'tier-strong',
    high: 'tier-strong',
  }),
  statusDefault: 'status-todo',
  statusMap: Object.freeze({
    running: 'status-running',
    in_progress: 'status-running',
    active: 'status-running',
    working: 'status-running',
    doing: 'status-running',
    done: 'status-done',
    completed: 'status-done',
    complete: 'status-done',
    ok: 'status-done',
    success: 'status-done',
    passed: 'status-done',
    failed: 'status-failed',
    error: 'status-failed',
    errored: 'status-failed',
    skipped: 'status-skipped',
    blocked: 'status-skipped',
    paused: 'status-skipped',
    cancelled: 'status-skipped',
    stopped: 'status-skipped',
    review: 'status-skipped',
  }),
  categoryDefault: 'cat-all',
  categoryMap: Object.freeze({
    user: 'cat-user',
    prefs: 'cat-user',
    preference: 'cat-user',
    feedback: 'cat-feedback',
    project: 'cat-project',
    reference: 'cat-reference',
    refs: 'cat-reference',
  }),
});

const ICON_SET = new Set(ICON_NAMES);

export function isValidIconName(name) {
  return typeof name === 'string' && ICON_SET.has(name);
}

export function resolveIconName(name, fallback = ICON_RULES.statusDefault) {
  if (isValidIconName(name)) return name;
  return isValidIconName(fallback) ? fallback : 'status-todo';
}

export function roleIconName(bot) {
  const rawRole = typeof bot === 'string'
    ? bot
    : (bot && (bot.role || bot.kind || bot.type || bot.name)) || '';
  const s = String(rawRole).trim().toLowerCase();
  for (const rule of ICON_RULES.rolePatterns) {
    if (rule.match.some((kw) => s.includes(kw))) return rule.icon;
  }
  if (bot && typeof bot === 'object' && bot.external && !s.includes('worker')) {
    return 'role-external';
  }
  return ICON_RULES.roleDefault;
}

export function isExternalBot(bot) {
  if (!bot || typeof bot !== 'object') {
    return String(bot || '').toLowerCase().includes('external');
  }
  const s = String(bot.role || bot.kind || '').toLowerCase();
  return Boolean(bot.external || s.includes('external'));
}

export function tierIconName(tier) {
  const s = String(tier || '').trim().toLowerCase();
  return ICON_RULES.tierMap[s] || ICON_RULES.tierDefault;
}

export function statusIconName(status) {
  const s = String(status || '').trim().toLowerCase();
  return ICON_RULES.statusMap[s] || ICON_RULES.statusDefault;
}

export function categoryIconName(type) {
  const s = String(type || '').trim().toLowerCase();
  return ICON_RULES.categoryMap[s] || ICON_RULES.categoryDefault;
}

export function statCardMeta(kind, value, label = '') {
  const n = Number(value) || 0;
  const zero = !(n > 0);
  const icon = kind === 'running' ? 'status-running' : (kind === 'error' ? 'stat-error' : 'stat-total');
  const tone = zero ? 'zero' : (kind === 'running' ? 'accent' : (kind === 'error' ? 'err' : 'neutral'));
  return {
    kind,
    value: n,
    zero,
    icon,
    spin: kind === 'running' && !zero,
    tone,
    ariaLabel: `${label} ${n}`.trim(),
  };
}

export function renderSpriteSvg() {
  const symbols = ICON_NAMES.map((name) => (
    `<symbol id="st-i-${name}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">${ICONS[name]}</symbol>`
  )).join('');
  return `<svg id="st-icon-sprite" class="st-sprite" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">${symbols}</svg>`;
}
