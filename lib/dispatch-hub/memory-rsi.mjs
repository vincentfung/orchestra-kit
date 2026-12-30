// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Deterministic RSI (Recursive Self-Improvement) engine for Orchestra Kit v2.6.0.
// Strictly zero third-party dependencies, zero CLI spawning on hot paths,
// and hard constitutional lock isolation.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkStandardRefDrift, extractProjectIdFromMeta, ZERO_CONFIG_POLICY } from './memory-policy.mjs';
import { safeText } from './schema.mjs';

export const LIFECYCLE_STATES = Object.freeze(['candidate', 'shadow', 'active', 'deprecated', 'superseded']);

export const DEFAULT_RSI_CONFIG = Object.freeze({
  shadowMinSessions: 2,
  promoteMinSessions: 3,
  promoteMinScore: 0.72,
  deprecateBelowScore: 0.45,
  deprecateMinSamples: 3,
  candidateExpireDays: 30,
  staleDays: 60,
  crossWorkspacePromoteCount: 3,
  crossProjectPromoteCount: 3,
  crossDomainPromoteCount: 2,
});

const VALID_RSI_OUTCOMES = new Set(['implicit_pass', 'violation']);

function defaultStateDir(env = process.env) {
  if (env?.ORCHESTRA_KIT_HOME) return path.resolve(env.ORCHESTRA_KIT_HOME);
  const home = env?.HOME || env?.USERPROFILE || os.homedir();
  return path.join(home, '.orchestra-kit');
}

function metricsFile(stateDir = null, env = process.env) {
  return path.join(stateDir ? path.resolve(stateDir) : defaultStateDir(env), 'memory-index', 'metrics.jsonl');
}

function normalizeRsiConfig(policy = ZERO_CONFIG_POLICY) {
  const r = policy?.rsi && typeof policy.rsi === 'object' ? policy.rsi : {};
  const num = (v, fb, min = 0) => (Number.isFinite(Number(v)) && Number(v) >= min ? Number(v) : fb);
  return {
    shadowMinSessions: Math.trunc(num(r.shadowMinSessions, DEFAULT_RSI_CONFIG.shadowMinSessions, 1)),
    promoteMinSessions: Math.trunc(num(r.promoteMinSessions, DEFAULT_RSI_CONFIG.promoteMinSessions, 1)),
    promoteMinScore: num(r.promoteMinScore, DEFAULT_RSI_CONFIG.promoteMinScore, 0),
    deprecateBelowScore: num(r.deprecateBelowScore, DEFAULT_RSI_CONFIG.deprecateBelowScore, 0),
    deprecateMinSamples: Math.trunc(num(r.deprecateMinSamples, DEFAULT_RSI_CONFIG.deprecateMinSamples, 1)),
    candidateExpireDays: Math.trunc(num(r.candidateExpireDays, DEFAULT_RSI_CONFIG.candidateExpireDays, 1)),
    staleDays: Math.trunc(num(r.staleDays, DEFAULT_RSI_CONFIG.staleDays, 1)),
    crossWorkspacePromoteCount: Math.trunc(num(r.crossWorkspacePromoteCount, DEFAULT_RSI_CONFIG.crossWorkspacePromoteCount, 2)),
    crossProjectPromoteCount: Math.trunc(num(r.crossProjectPromoteCount, DEFAULT_RSI_CONFIG.crossProjectPromoteCount, 2)),
    crossDomainPromoteCount: Math.trunc(num(r.crossDomainPromoteCount, DEFAULT_RSI_CONFIG.crossDomainPromoteCount, 2)),
  };
}

/**
 * Constitutional records (`revisable: false`, or `authority: explicit-user` unless
 * explicitly marked `revisable: true`) are hard-locked against automatic RSI mutation,
 * demotion, or deprecation.
 */
export function isConstitutionalRecord(record = {}) {
  if (!record || typeof record !== 'object') return false;
  if (record.revisable === false || String(record.revisable).toLowerCase() === 'false') {
    return true;
  }
  const auth = String(record.authority || '').toLowerCase();
  if (auth === 'explicit-user' && record.revisable !== true && String(record.revisable).toLowerCase() !== 'true') {
    return true;
  }
  return false;
}

/**
 * Laplace-smoothed effectiveness score:
 * E(r) = (u + 0.5*p + 1) / (u + 0.5*p + 2*o + 3*v + 2)
 */
export function computeEffectivenessScore({ used = 0, implicitPass = 0, outdated = 0, violation = 0 } = {}) {
  const safeNum = (x) => {
    const n = Number(x);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const u = safeNum(used);
  const p = safeNum(implicitPass);
  const o = safeNum(outdated);
  const v = safeNum(violation);
  const num = u + 0.5 * p + 1;
  const den = u + 0.5 * p + 2 * o + 3 * v + 2;
  return Number((num / den).toFixed(4));
}

export function recordRsiOutcome(stateDir, {
  memoryId = '',
  outcome = '',
  host = '',
  sessionId = '',
  now = () => Date.now(),
} = {}, env = process.env) {
  const cleanId = safeText(String(memoryId || ''), 160);
  if (!cleanId || !VALID_RSI_OUTCOMES.has(outcome)) return null;
  const entry = {
    ts: new Date(now()).toISOString(),
    event: 'rsi.outcome',
    memoryId: cleanId,
    outcome,
    ...(host ? { host: safeText(String(host), 32) } : {}),
    ...(sessionId ? { session: safeText(String(sessionId).slice(0, 12), 16) } : {}),
  };
  const file = metricsFile(stateDir, env);
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8');
  } catch {
    // fail open
  }
  return entry;
}

export function loadRsiMetrics(stateDir = null, env = process.env) {
  const file = metricsFile(stateDir, env);
  const map = new Map();
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return map;
  }

  const ensure = (id) => {
    let st = map.get(id);
    if (!st) {
      st = {
        used: 0,
        implicitPass: 0,
        outdated: 0,
        violation: 0,
        trailingOutdated: 0,
        sessions: new Set(),
        lastHitAtMs: 0,
      };
      map.set(id, st);
    }
    return st;
  };

  for (const line of raw.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const id = obj?.memoryId;
    if (!id || typeof id !== 'string') continue;
    const st = ensure(id);
    const tsMs = Date.parse(obj.ts || '');
    if (Number.isFinite(tsMs) && tsMs > st.lastHitAtMs) st.lastHitAtMs = tsMs;
    if (obj.session) st.sessions.add(String(obj.session));

    if (obj.event === 'thought.feedback') {
      if (obj.verdict === 'used') {
        st.used += 1;
        st.trailingOutdated = 0;
      } else if (obj.verdict === 'known' || obj.verdict === 'all_clear') {
        st.trailingOutdated = 0;
      } else if (obj.verdict === 'outdated') {
        st.outdated += 1;
        st.trailingOutdated += 1;
      }
    } else if (obj.event === 'rsi.outcome') {
      if (obj.outcome === 'implicit_pass') {
        st.implicitPass += 1;
      } else if (obj.outcome === 'violation') {
        st.violation += 1;
      }
    }
  }

  return map;
}

export function evaluateLifecycleTransition(record = {}, stats = {}, { policyConfig = ZERO_CONFIG_POLICY, nowMs = Date.now() } = {}) {
  const cfg = normalizeRsiConfig(policyConfig);
  const current = LIFECYCLE_STATES.includes(String(record.lifecycle || '').toLowerCase())
    ? String(record.lifecycle).toLowerCase()
    : (String(record.status || '').toLowerCase() === 'superseded' ? 'superseded' : 'active');
  const used = Number(stats.used || 0);
  const implicitPass = Number(stats.implicitPass || 0);
  const outdated = Number(stats.outdated || 0);
  const violation = Number(stats.violation || 0);
  const trailingOutdated = Number(stats.trailingOutdated || 0);
  const sampleCount = used + implicitPass + outdated + violation;
  const sessionCount = stats.sessions instanceof Set ? stats.sessions.size : (Number(stats.sessionCount) || 0);
  const score = computeEffectivenessScore({ used, implicitPass, outdated, violation });
  const locked = isConstitutionalRecord(record);

  if (locked) {
    return {
      current,
      next: current,
      changed: false,
      locked: true,
      score,
      reason: 'constitutional-lock',
    };
  }

  if (current === 'superseded' || current === 'deprecated') {
    return { current, next: current, changed: false, locked: false, score, reason: 'terminal-state' };
  }

  const refMs = Math.max(
    Number(stats.lastHitAtMs) || 0,
    Number.isFinite(Date.parse(record.asOf || '')) ? Date.parse(record.asOf) : 0,
    Number.isFinite(Date.parse(record.updatedAt || '')) ? Date.parse(record.updatedAt) : 0,
  );
  const idleDays = refMs > 0 ? (nowMs - refMs) / 86_400_000 : 0;

  if (current === 'candidate') {
    if (sessionCount >= cfg.shadowMinSessions) {
      return { current, next: 'shadow', changed: true, locked: false, score, reason: `sessions:${sessionCount}>=${cfg.shadowMinSessions}` };
    }
    if (idleDays >= cfg.candidateExpireDays) {
      return { current, next: 'deprecated', changed: true, locked: false, score, reason: `candidate-stale:${Math.floor(idleDays)}d` };
    }
  } else if (current === 'shadow') {
    if (trailingOutdated >= 2 || violation >= 2) {
      return { current, next: 'deprecated', changed: true, locked: false, score, reason: trailingOutdated >= 2 ? 'outdated-streak' : 'violations' };
    }
    if (sessionCount >= cfg.promoteMinSessions && score >= cfg.promoteMinScore && violation === 0) {
      return { current, next: 'active', changed: true, locked: false, score, reason: `promoted:${score}>=${cfg.promoteMinScore}` };
    }
  } else if (current === 'active') {
    if (trailingOutdated >= 2) {
      return { current, next: 'deprecated', changed: true, locked: false, score, reason: 'outdated-streak' };
    }
    if (sampleCount >= cfg.deprecateMinSamples && score < cfg.deprecateBelowScore) {
      return { current, next: 'deprecated', changed: true, locked: false, score, reason: `low-score:${score}<${cfg.deprecateBelowScore}` };
    }
    if (idleDays >= cfg.staleDays && used + implicitPass === 0) {
      return { current, next: 'deprecated', changed: true, locked: false, score, reason: `stale:${Math.floor(idleDays)}d` };
    }
  }

  return { current, next: current, changed: false, locked: false, score, reason: 'hold' };
}

/**
 * Dual-mode cross-layer abstraction proposal generator:
 * - Zero-Config mode: pattern seen across >= 3 distinct workspaces with v=0 -> global feedback (shadow).
 * - Policy mode:
 *   - same domain across >= 3 distinct project_id -> L2 domain rule proposal.
 *   - >= 2 distinct domains -> L1 defaultDomain rule proposal (always requires human approval).
 */
export function detectCrossLayerProposals(curatedItems = [], episodes = [], metricsMap = new Map(), policy = ZERO_CONFIG_POLICY) {
  const cfg = normalizeRsiConfig(policy);
  const proposals = [];
  const seenKeys = new Set();

  const pushProposal = (p) => {
    if (seenKeys.has(p.key)) return;
    seenKeys.add(p.key);
    proposals.push(p);
  };

  if (!policy?.active) {
    const byLesson = new Map();
    for (const item of curatedItems) {
      if (item.type !== 'project') continue;
      if (isConstitutionalRecord(item)) continue;
      const st = metricsMap.get(item.id) || {};
      if ((st.violation || 0) > 0) continue;
      const ws = String(item.workspace || '').trim().toLowerCase();
      if (!ws) continue;
      const sig = String(item.title || '').toLowerCase().replace(/\s+/g, ' ').trim();
      if (!sig) continue;
      let grp = byLesson.get(sig);
      if (!grp) { grp = { title: item.title, workspaces: new Set(), sourceIds: [] }; byLesson.set(sig, grp); }
      grp.workspaces.add(ws);
      grp.sourceIds.push(item.id);
    }
    for (const ep of episodes) {
      const lesson = String(ep?.lesson?.text || '').trim();
      const ws = String(ep?.project || '').trim().toLowerCase();
      if (!lesson || !ws) continue;
      const sig = lesson.toLowerCase().replace(/\s+/g, ' ').slice(0, 80);
      let grp = byLesson.get(sig);
      if (!grp) { grp = { title: lesson.slice(0, 100), workspaces: new Set(), sourceIds: [] }; byLesson.set(sig, grp); }
      grp.workspaces.add(ws);
      grp.sourceIds.push(ep.id);
    }
    for (const [sig, grp] of byLesson.entries()) {
      if (grp.workspaces.size >= cfg.crossWorkspacePromoteCount) {
        pushProposal({
          key: `ws:${sig}`,
          kind: 'workspace-to-global',
          title: grp.title,
          targetLayer: 'feedback',
          targetLifecycle: 'shadow',
          requiresHumanApproval: false,
          count: grp.workspaces.size,
          scopes: [...grp.workspaces].sort(),
          sourceIds: [...new Set(grp.sourceIds)].slice(0, 8),
        });
      }
    }
    return proposals;
  }

  // Policy mode: L3 -> L2 (same domain across >= N projects) and L2 -> L1 (>= M domains)
  const byDomainSig = new Map();
  const byCrossDomainSig = new Map();
  for (const item of curatedItems) {
    if (isConstitutionalRecord(item)) continue;
    const lc = String(item.lifecycle || '').toLowerCase();
    const stName = String(item.status || '').toLowerCase();
    if (lc === 'deprecated' || lc === 'superseded' || stName === 'superseded' || stName === 'archived') continue;
    const mStats = metricsMap.get(item.id) || {};
    if ((mStats.violation || 0) > 0) continue;
    const dom = String(item.domain || policy.defaultDomain || '').toUpperCase();
    const pid = extractProjectIdFromMeta(item);
    const sig = String(item.title || '').toLowerCase().replace(/\s+/g, ' ').trim();
    if (!sig || !dom) continue;

    if (pid) {
      const dk = `${dom}::${sig}`;
      let dg = byDomainSig.get(dk);
      if (!dg) { dg = { domain: dom, title: item.title, projects: new Set(), sourceIds: [] }; byDomainSig.set(dk, dg); }
      dg.projects.add(pid);
      dg.sourceIds.push(item.id);
    }

    if (dom !== policy.defaultDomain) {
      let cg = byCrossDomainSig.get(sig);
      if (!cg) { cg = { title: item.title, domains: new Set(), sourceIds: [] }; byCrossDomainSig.set(sig, cg); }
      cg.domains.add(dom);
      cg.sourceIds.push(item.id);
    }
  }

  for (const [dk, dg] of byDomainSig.entries()) {
    if (dg.projects.size >= cfg.crossProjectPromoteCount) {
      pushProposal({
        key: `l3l2:${dk}`,
        kind: 'project-to-domain',
        title: dg.title,
        targetLayer: `L2:${dg.domain}`,
        targetDomain: dg.domain,
        targetLifecycle: 'shadow',
        requiresHumanApproval: true,
        count: dg.projects.size,
        scopes: [...dg.projects].sort(),
        sourceIds: [...new Set(dg.sourceIds)].slice(0, 8),
      });
    }
  }

  for (const [sig, cg] of byCrossDomainSig.entries()) {
    if (cg.domains.size >= cfg.crossDomainPromoteCount) {
      pushProposal({
        key: `l2l1:${sig}`,
        kind: 'domain-to-global',
        title: cg.title,
        targetLayer: `L1:${policy.defaultDomain}`,
        targetDomain: policy.defaultDomain,
        targetLifecycle: 'shadow',
        requiresHumanApproval: true,
        count: cg.domains.size,
        scopes: [...cg.domains].sort(),
        sourceIds: [...new Set(cg.sourceIds)].slice(0, 8),
      });
    }
  }

  return proposals;
}

export function buildRsiHealthSummary(storeDir = '', {
  stateDir = null,
  env = process.env,
  curatedItems = [],
  episodes = [],
  policy = ZERO_CONFIG_POLICY,
  roots = [],
  now = () => Date.now(),
} = {}) {
  const nowMs = now();
  const metricsMap = loadRsiMetrics(stateDir, env);
  const counts = {
    total: curatedItems.length,
    constitutionalLocked: 0,
    candidate: 0,
    shadow: 0,
    active: 0,
    deprecated: 0,
    superseded: 0,
  };
  const rules = [];
  const transitions = [];

  for (const item of curatedItems) {
    const id = item.id || item.relPath || '';
    const st = metricsMap.get(id) || { used: 0, implicitPass: 0, outdated: 0, violation: 0, trailingOutdated: 0, sessions: new Set(), lastHitAtMs: 0 };
    const ev = evaluateLifecycleTransition(item, st, { policyConfig: policy, nowMs });
    if (ev.locked) counts.constitutionalLocked += 1;
    if (counts[ev.current] != null) counts[ev.current] += 1;
    if (ev.changed) {
      transitions.push({ id, title: item.title || id, from: ev.current, to: ev.next, reason: ev.reason, score: ev.score });
    }
    const samples = st.used + st.implicitPass + st.outdated + st.violation;
    if (samples > 0 || ev.current === 'shadow' || ev.current === 'candidate' || ev.locked) {
      rules.push({
        id,
        title: item.title || id,
        type: item.type || 'reference',
        domain: item.domain || '',
        project_id: extractProjectIdFromMeta(item),
        lifecycle: ev.current,
        locked: ev.locked,
        score: ev.score,
        used: st.used,
        implicitPass: st.implicitPass,
        outdated: st.outdated,
        violation: st.violation,
        sessions: st.sessions instanceof Set ? st.sessions.size : 0,
        suggestedLifecycle: ev.next,
      });
    }
  }

  rules.sort((a, b) => (a.locked === b.locked ? a.score - b.score : (a.locked ? 1 : -1)));
  const proposals = detectCrossLayerProposals(curatedItems, episodes, metricsMap, policy);
  const safeRoots = Array.isArray(roots) && roots.length > 0 ? roots : (storeDir ? [storeDir] : []);
  const drift = checkStandardRefDrift(curatedItems, policy, { roots: safeRoots });

  return {
    mode: policy?.active ? 'policy' : 'zero-config',
    counts,
    rules: rules.slice(0, 40),
    transitions: transitions.slice(0, 20),
    proposals: proposals.slice(0, 20),
    standardRefDrift: drift,
    storeDir: storeDir ? path.basename(storeDir) : '',
  };
}
