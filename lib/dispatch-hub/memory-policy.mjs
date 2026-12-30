// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Zero-dependency optional taxonomy policy pack loader & validator.
// Mechanism vs. Policy separation: the open-source core ships zero personal
// domain codes, bot aliases, or private paths. Users may optionally mount
// `<storeDir>/taxonomy.json` (schema: 1) inside their private memory store.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const POLICY_FILE_NAME = 'taxonomy.json';
export const POLICY_SCHEMA_VERSION = 1;
export const DEFAULT_DOMAIN_ZERO = 'global';

export const DEFAULT_SLICE_BUDGET = Object.freeze({
  l1GlobalMaxRatio: 0.30,
  l2DomainMaxRatio: 0.35,
  l3ProjectMaxRatio: 0.35,
  l4ThoughtsMaxItems: 2,
});

export const ZERO_CONFIG_POLICY = Object.freeze({
  schema: POLICY_SCHEMA_VERSION,
  mode: 'zero-config',
  active: false,
  name: '',
  version: '',
  defaultDomain: DEFAULT_DOMAIN_ZERO,
  allowLegacyAliases: true,
  domains: Object.freeze({}),
  aliasMap: Object.freeze({}),
  projectIdPattern: '',
  projectIdRegex: null,
  workspaceMap: Object.freeze({}),
  roleLeases: Object.freeze({}),
  externalStandards: Object.freeze({ cloudRoot: '', knownDocs: Object.freeze([]) }),
  sliceBudget: DEFAULT_SLICE_BUDGET,
  rsi: Object.freeze({}),
  sync: Object.freeze({}),
  agentChannels: Object.freeze({}),
  sha256: '',
  policyError: '',
});

const MAX_POLICY_BYTES = 256 * 1024;
const MAX_STANDARD_REF_BYTES = 16 * 1024 * 1024;
const MAX_REGEX_LEN = 160;
const DOMAIN_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,31}$/;
const LEADING_TAG_LINE_RE = /^(?:\s*\[([A-Za-z0-9][A-Za-z0-9_-]{0,31})\])+/;
const PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const policyCache = new Map(); // resolvedPath -> { key, policy }

function cleanControl(val, maxLen = 120) {
  return String(val ?? '')
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function normalizeSliceBudget(raw) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const ratio = (v, fb) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= 1 ? n : fb;
  };
  const l1 = ratio(r.l1GlobalMaxRatio, DEFAULT_SLICE_BUDGET.l1GlobalMaxRatio);
  const l2 = ratio(r.l2DomainMaxRatio, DEFAULT_SLICE_BUDGET.l2DomainMaxRatio);
  const l3 = ratio(r.l3ProjectMaxRatio, DEFAULT_SLICE_BUDGET.l3ProjectMaxRatio);
  const total = l1 + l2 + l3;
  const scale = total > 0 ? 1 / total : 1;
  const l4Raw = Number(r.l4ThoughtsMaxItems);
  return {
    l1GlobalMaxRatio: Number((l1 * scale).toFixed(4)),
    l2DomainMaxRatio: Number((l2 * scale).toFixed(4)),
    l3ProjectMaxRatio: Number((l3 * scale).toFixed(4)),
    l4ThoughtsMaxItems: Number.isFinite(l4Raw) && l4Raw >= 0 && l4Raw <= 10 ? Math.trunc(l4Raw) : DEFAULT_SLICE_BUDGET.l4ThoughtsMaxItems,
  };
}

function isQuantifierChar(ch) {
  return ch === '+' || ch === '*' || ch === '{';
}

function compileSafeRegex(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim() || pattern.length > MAX_REGEX_LEN) return null;
  // Disallow backreferences and lookarounds.
  if (/\\[1-9]/.test(pattern) || /\(\?[<=!]/.test(pattern)) return null;
  // Bracket-stack scan: reject any group containing a quantifier or alternation
  // when that group (or any enclosing ancestor group) is itself repeated.
  const stack = [];
  let escaped = false;
  let inCharClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === '\\') {
      escaped = true;
      continue;
    }
    if (inCharClass) {
      if (ch === ']') inCharClass = false;
      continue;
    }
    if (ch === '[') {
      inCharClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuant: false, hasAlt: false });
      continue;
    }
    if (ch === ')') {
      if (!stack.length) return null;
      const frame = stack.pop();
      const next = pattern[i + 1] || '';
      const repeated = isQuantifierChar(next);
      if (repeated && (frame.hasQuant || frame.hasAlt)) return null;
      if (stack.length > 0) {
        const parent = stack[stack.length - 1];
        if (frame.hasQuant || repeated) parent.hasQuant = true;
        if (frame.hasAlt) parent.hasAlt = true;
      }
      continue;
    }
    if (stack.length > 0) {
      const top = stack[stack.length - 1];
      if (ch === '|' ) top.hasAlt = true;
      else if (ch === '+' || ch === '*' || ch === '?' || ch === '{') top.hasQuant = true;
    }
  }
  if (stack.length > 0 || inCharClass) return null;
  try {
    return new RegExp(pattern);
  } catch {
    return null;
  }
}

function buildZeroPolicy(policyError = '') {
  return {
    ...ZERO_CONFIG_POLICY,
    domains: Object.create(null),
    aliasMap: Object.create(null),
    workspaceMap: Object.create(null),
    roleLeases: Object.create(null),
    externalStandards: { cloudRoot: '', knownDocs: [] },
    sliceBudget: { ...DEFAULT_SLICE_BUDGET },
    rsi: {},
    sync: {},
    agentChannels: Object.create(null),
    policyError,
  };
}

/**
 * Load and validate optional `<storeDir>/taxonomy.json` with mtime:size:sha256 hot reload.
 * Missing file -> zero-config (no error). Corrupt/invalid file -> Fail-Open zero-config + policyError.
 */
export function loadTaxonomyPolicy(storeDir, { env = process.env } = {}) {
  const overridePath = env?.ORCHESTRA_TAXONOMY_PATH ? path.resolve(env.ORCHESTRA_TAXONOMY_PATH) : '';
  const policyFile = overridePath || (storeDir ? path.join(path.resolve(storeDir), POLICY_FILE_NAME) : '');
  if (!policyFile) return buildZeroPolicy('');

  let st;
  try {
    st = fs.statSync(policyFile);
    if (!st.isFile()) return buildZeroPolicy('');
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      policyCache.delete(policyFile);
      return buildZeroPolicy('');
    }
    return buildZeroPolicy(`unreadable policy file: ${cleanControl(err?.message || err?.code || 'error', 120)}`);
  }

  if (st.size > MAX_POLICY_BYTES) {
    return buildZeroPolicy(`taxonomy.json exceeds ${MAX_POLICY_BYTES} bytes limit`);
  }

  let rawText = '';
  try {
    rawText = fs.readFileSync(policyFile, 'utf8');
  } catch (err) {
    return buildZeroPolicy(`failed reading taxonomy.json: ${cleanControl(err?.message || 'error', 120)}`);
  }

  const sha256 = createHash('sha256').update(rawText, 'utf8').digest('hex').slice(0, 16);
  const quickKey = `${st.mtimeMs}:${st.size}:${sha256}`;
  const cached = policyCache.get(policyFile);
  if (cached && cached.quickKey === quickKey) {
    return cached.policy;
  }
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    const fallback = buildZeroPolicy(`invalid JSON in taxonomy.json: ${cleanControl(err?.message || 'parse error', 120)}`);
    fallback.sha256 = sha256;
    policyCache.set(policyFile, { quickKey, policy: fallback });
    return fallback;
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    const fallback = buildZeroPolicy('taxonomy.json root must be a JSON object');
    fallback.sha256 = sha256;
    policyCache.set(policyFile, { quickKey, policy: fallback });
    return fallback;
  }

  if (parsed.schema !== POLICY_SCHEMA_VERSION) {
    const fallback = buildZeroPolicy(`unsupported taxonomy.json schema: ${cleanControl(parsed.schema, 24)} (expected ${POLICY_SCHEMA_VERSION})`);
    fallback.sha256 = sha256;
    policyCache.set(policyFile, { quickKey, policy: fallback });
    return fallback;
  }

  const rawDomains = parsed.domains && typeof parsed.domains === 'object' && !Array.isArray(parsed.domains)
    ? parsed.domains
    : null;
  if (!rawDomains || Object.keys(rawDomains).length === 0) {
    const fallback = buildZeroPolicy('taxonomy.json must define a non-empty domains map');
    fallback.sha256 = sha256;
    policyCache.set(policyFile, { quickKey, policy: fallback });
    return fallback;
  }

  const domains = Object.create(null);
  const aliasMap = Object.create(null);
  const allowLegacyAliases = parsed.allowLegacyAliases !== false;
  for (const [code, spec] of Object.entries(rawDomains)) {
    if (PROTO_KEYS.has(code)) continue;
    const cleanCode = cleanControl(code, 32).toUpperCase();
    if (!DOMAIN_CODE_RE.test(cleanCode) || PROTO_KEYS.has(cleanCode.toLowerCase())) continue;
    const s = spec && typeof spec === 'object' ? spec : {};
    const legacyAliases = Array.isArray(s.legacyAliases)
      ? s.legacyAliases.map((a) => cleanControl(a, 32).toUpperCase()).filter((a) => DOMAIN_CODE_RE.test(a) && !PROTO_KEYS.has(a.toLowerCase()))
      : [];
    domains[cleanCode] = {
      label: cleanControl(s.label || cleanCode, 80),
      bizLayerDefault: cleanControl(s.bizLayerDefault || 'L2', 16),
      description: cleanControl(s.description || '', 240),
      legacyAliases,
    };
    if (allowLegacyAliases) {
      for (const alias of legacyAliases) aliasMap[alias] = cleanCode;
    }
  }

  if (!Object.keys(domains).length) {
    const fallback = buildZeroPolicy('taxonomy.json contains no valid domain codes');
    fallback.sha256 = sha256;
    policyCache.set(policyFile, { quickKey, policy: fallback });
    return fallback;
  }

  const rawDefault = cleanControl(parsed.defaultDomain || '', 32).toUpperCase();
  const defaultDomain = domains[rawDefault] ? rawDefault : Object.keys(domains)[0];
  const projectIdPattern = typeof parsed.projectIdPattern === 'string' ? parsed.projectIdPattern.trim() : '';
  const projectIdRegex = compileSafeRegex(projectIdPattern);
  const workspaceMap = Object.create(null);
  if (parsed.workspaceMap && typeof parsed.workspaceMap === 'object' && !Array.isArray(parsed.workspaceMap)) {
    for (const [k, v] of Object.entries(parsed.workspaceMap)) {
      if (PROTO_KEYS.has(k)) continue;
      const wk = cleanControl(k, 80).toLowerCase();
      if (!wk || PROTO_KEYS.has(wk)) continue;
      const target = cleanControl(v, 32).toUpperCase();
      if (domains[target] || aliasMap[target]) {
        workspaceMap[wk] = aliasMap[target] || target;
      }
    }
  }

  const roleLeases = Object.create(null);
  if (parsed.roleLeases && typeof parsed.roleLeases === 'object' && !Array.isArray(parsed.roleLeases)) {
    for (const [role, spec] of Object.entries(parsed.roleLeases)) {
      if (PROTO_KEYS.has(role)) continue;
      const rk = cleanControl(role, 40).toLowerCase();
      if (!rk || PROTO_KEYS.has(rk) || !spec || typeof spec !== 'object') continue;
      const writeDomains = Array.isArray(spec.writeDomains)
        ? spec.writeDomains
            .map((d) => {
              if (d === '*') return '*';
              const up = cleanControl(d, 32).toUpperCase();
              return aliasMap[up] || up;
            })
            .filter(Boolean)
        : [];
      roleLeases[rk] = {
        writeDomains,
        proposeOnly: Boolean(spec.proposeOnly),
        canEditConstitution: Boolean(spec.canEditConstitution),
      };
    }
  }

  const ext = parsed.externalStandards && typeof parsed.externalStandards === 'object' ? parsed.externalStandards : {};
  const externalStandards = {
    cloudRoot: cleanControl(ext.cloudRoot || '', 240),
    knownDocs: Array.isArray(ext.knownDocs)
      ? ext.knownDocs.map((d) => cleanControl(d, 160)).filter(Boolean).slice(0, 64)
      : [],
  };

  const policy = {
    schema: POLICY_SCHEMA_VERSION,
    mode: 'policy',
    active: true,
    name: cleanControl(parsed.name || 'custom-taxonomy', 80),
    version: cleanControl(parsed.version || '', 40),
    defaultDomain,
    allowLegacyAliases,
    domains,
    aliasMap,
    projectIdPattern,
    projectIdRegex,
    workspaceMap,
    roleLeases,
    externalStandards,
    sliceBudget: normalizeSliceBudget(parsed.sliceBudget),
    rsi: parsed.rsi && typeof parsed.rsi === 'object' && !Array.isArray(parsed.rsi) ? { ...parsed.rsi } : {},
    sync: parsed.sync && typeof parsed.sync === 'object' && !Array.isArray(parsed.sync) ? { ...parsed.sync } : {},
    agentChannels: parsed.agentChannels && typeof parsed.agentChannels === 'object' && !Array.isArray(parsed.agentChannels)
      ? { ...parsed.agentChannels }
      : {},
    sha256,
    policyError: projectIdPattern && !projectIdRegex ? 'invalid or unsafe projectIdPattern ignored' : '',
  };

  policyCache.set(policyFile, { quickKey, policy });
  return policy;
}

export function clearTaxonomyPolicyCache() {
  policyCache.clear();
}

export function normalizeDomainCode(rawDomain, policy = ZERO_CONFIG_POLICY) {
  const clean = cleanControl(rawDomain || '', 32);
  if (!clean) return '';
  if (!policy?.active) return clean.toLowerCase();
  const upper = clean.toUpperCase();
  if (policy.domains[upper]) return upper;
  if (policy.aliasMap?.[upper]) return policy.aliasMap[upper];
  return upper;
}

export function extractProjectIdFromMeta(meta = {}) {
  const raw = meta?.project_id ?? meta?.projectId ?? '';
  if (typeof raw !== 'string' && typeof raw !== 'number') return '';
  return cleanControl(raw, 64);
}

export function validateMemoryMeta(meta = {}, policy = ZERO_CONFIG_POLICY) {
  const warnings = [];
  const errors = [];
  const rawDomain = cleanControl(meta.domain || '', 32);
  const rawProjectId = extractProjectIdFromMeta(meta);
  const rawWorkspace = cleanControl(meta.workspace || '', 120);
  const teamRole = cleanControl(meta.teamRole || meta.role || '', 40).toLowerCase();

  if (!policy?.active) {
    return {
      ok: true,
      mode: 'zero-config',
      domain: rawDomain ? rawDomain.toLowerCase() : DEFAULT_DOMAIN_ZERO,
      project_id: rawProjectId,
      workspace: rawWorkspace,
      warnings,
      errors,
      leaseViolation: false,
    };
  }

  let domain = rawDomain ? normalizeDomainCode(rawDomain, policy) : '';
  if (domain && !policy.domains[domain]) {
    warnings.push(`unknown-domain:${domain}->${policy.defaultDomain}`);
    domain = policy.defaultDomain;
  }

  let projectId = rawProjectId;
  if (projectId) {
    if (policy.projectIdRegex && !policy.projectIdRegex.test(projectId)) {
      warnings.push(`invalid-project-id:${projectId}`);
    }
    const prefix = projectId.split('-')[0].toUpperCase();
    const mappedPrefix = policy.aliasMap?.[prefix] || prefix;
    if (policy.domains[mappedPrefix]) {
      if (!domain) {
        domain = mappedPrefix;
      } else if (domain !== mappedPrefix) {
        warnings.push(`domain-project-mismatch:${domain}!=${mappedPrefix}`);
      }
    }
  }

  if (!domain) domain = policy.defaultDomain;

  let leaseViolation = false;
  if (teamRole && !PROTO_KEYS.has(teamRole) && policy.roleLeases && Object.prototype.hasOwnProperty.call(policy.roleLeases, teamRole)) {
    const lease = policy.roleLeases[teamRole];
    if (lease.proposeOnly) {
      leaseViolation = true;
      errors.push(`role-propose-only:${teamRole}`);
    } else if (Array.isArray(lease.writeDomains)) {
      const allowed = lease.writeDomains.includes('*') || lease.writeDomains.includes(domain);
      if (!allowed) {
        leaseViolation = true;
        errors.push(`role-domain-denied:${teamRole}:${domain}`);
      }
    }
  }

  return {
    ok: errors.length === 0,
    mode: 'policy',
    domain,
    project_id: projectId,
    workspace: rawWorkspace,
    warnings,
    errors,
    leaseViolation,
  };
}

export function inferDomainFromContext({ domain = '', projectId = '', project_id = '', workspace = '', text = '', tags = [] } = {}, policy = ZERO_CONFIG_POLICY) {
  const pid = cleanControl(project_id || projectId || '', 64);
  if (!policy?.active) {
    if (domain) return cleanControl(domain, 32).toLowerCase();
    return DEFAULT_DOMAIN_ZERO;
  }

  if (domain) {
    const norm = normalizeDomainCode(domain, policy);
    if (policy.domains[norm]) return norm;
  }

  if (pid) {
    const prefix = pid.split('-')[0].toUpperCase();
    const mapped = policy.aliasMap?.[prefix] || prefix;
    if (policy.domains[mapped]) return mapped;
  }

  const wsBase = path.basename(String(workspace || '').replace(/^repo:|^dir:/i, '').replace(/[\\/]+$/, '')).toLowerCase();
  if (wsBase && policy.workspaceMap?.[wsBase]) {
    return policy.workspaceMap[wsBase];
  }

  const leading = extractLeadingTags(text, policy);
  if (leading.domain && policy.domains[leading.domain]) return leading.domain;

  const tagList = Array.isArray(tags) ? tags : [];
  for (const tag of tagList) {
    const norm = normalizeDomainCode(tag, policy);
    if (policy.domains[norm]) return norm;
  }

  return policy.defaultDomain;
}

/**
 * Extract leading `[CODE]` or `[CODE-P01]` markers from untrusted inbox prose.
 * Ignores Markdown links (`[label](url)`) and URLs.
 */
export function extractLeadingTags(inboxText = '', policy = ZERO_CONFIG_POLICY) {
  const lines = String(inboxText || '').replace(/\r\n/g, '\n').split('\n');
  let firstLine = '';
  for (const line of lines) {
    const t = line.trim();
    if (!t || t.startsWith('## time=')) continue;
    firstLine = t;
    break;
  }
  if (!firstLine) return { domain: '', project_id: '', rawTags: [] };
  // Skip lines whose leading bracket is a Markdown link/reference (`[text](url)`, `[text][ref]`, `[a][b](url)`).
  // Space-separated tag prefixes like `[DOMA] [DOMA-P03] note` remain valid.
  if (
    /^\[[^\]]+\]\s*\(/.test(firstLine)
    || /^\[[^\]]+\]\[/.test(firstLine)
    || /^https?:\/\//i.test(firstLine)
  ) {
    return { domain: '', project_id: '', rawTags: [] };
  }

  const m = LEADING_TAG_LINE_RE.exec(firstLine);
  if (!m) return { domain: '', project_id: '', rawTags: [] };
  const afterTags = firstLine.slice(m[0].length);
  if (/^\s*\(/.test(afterTags)) {
    return { domain: '', project_id: '', rawTags: [] };
  }

  const rawTags = [...m[0].matchAll(/\[([A-Za-z0-9][A-Za-z0-9_-]{0,31})\]/g)].map((x) => x[1]);
  let domain = '';
  let projectId = '';

  for (const tag of rawTags) {
    const upper = tag.toUpperCase();
    if (policy?.active) {
      if (policy.projectIdRegex?.test(upper) || /^[A-Z0-9]+-[PC]\d{2,}$/.test(upper)) {
        projectId = upper;
        const prefix = upper.split('-')[0];
        const mapped = policy.aliasMap?.[prefix] || prefix;
        if (!domain && policy.domains[mapped]) domain = mapped;
        continue;
      }
      const mapped = policy.aliasMap?.[upper] || upper;
      if (!domain && policy.domains[mapped]) {
        domain = mapped;
      }
    } else if (/^[A-Z0-9]+-[PC]\d{2,}$/i.test(tag)) {
      if (!projectId) projectId = upper;
      if (!domain) domain = tag.split('-')[0].toLowerCase();
    } else if (!domain) {
      domain = tag.toLowerCase();
    }
  }

  return { domain, project_id: projectId, rawTags };
}

function isInsideRoot(target, root) {
  const prefix = root.endsWith(path.sep) ? root : `${root}${path.sep}`;
  return target === root || target.startsWith(prefix);
}

/**
 * Inspect `standard_ref` pointers strictly inside explicitly provided local roots.
 * Fail-closed: when `roots` is empty or target escapes all allowed roots, returns
 * `remote-unverified` without touching the filesystem or leaking absolute host paths.
 */
export function checkStandardRefDrift(curatedItems = [], policy = ZERO_CONFIG_POLICY, { roots = [] } = {}) {
  const results = [];
  const allowedRoots = (Array.isArray(roots) ? roots : [])
    .filter((r) => typeof r === 'string' && r.trim())
    .map((r) => {
      try { return fs.realpathSync(path.resolve(r)); } catch { return path.resolve(r); }
    });

  for (const item of Array.isArray(curatedItems) ? curatedItems : []) {
    const rawRef = item?.standard_ref ?? item?.standardRef;
    if (!rawRef || typeof rawRef !== 'object') continue;
    const refPath = String(rawRef.path || '').trim();
    const expectedSha = String(rawRef.sha256 || '').trim().toLowerCase();
    if (!refPath) continue;
    const safeLabel = path.basename(refPath.replace(/\\/g, '/')) || 'standard-ref';

    if (allowedRoots.length === 0) {
      results.push({
        id: item.id || item.relPath || '',
        path: safeLabel,
        status: 'remote-unverified',
        expectedSha,
        actualSha: '',
      });
      continue;
    }

    let matchedRoot = '';
    let candidate = '';
    if (path.isAbsolute(refPath)) {
      const lexTarget = path.resolve(refPath);
      const rootHit = allowedRoots.find((r) => isInsideRoot(lexTarget, r));
      if (rootHit) {
        matchedRoot = rootHit;
        candidate = lexTarget;
      }
    } else {
      for (const root of allowedRoots) {
        const lexCand = path.resolve(root, refPath.replace(/^[/\\]+/, ''));
        if (isInsideRoot(lexCand, root)) {
          matchedRoot = root;
          candidate = lexCand;
          break;
        }
      }
    }

    if (!candidate || !matchedRoot) {
      results.push({
        id: item.id || item.relPath || '',
        path: safeLabel,
        status: 'remote-unverified',
        expectedSha,
        actualSha: '',
      });
      continue;
    }

    let realTarget = '';
    let st;
    try {
      realTarget = fs.realpathSync(candidate);
      if (!allowedRoots.some((r) => isInsideRoot(realTarget, r))) {
        results.push({ id: item.id || item.relPath || '', path: safeLabel, status: 'remote-unverified', expectedSha, actualSha: '' });
        continue;
      }
      st = fs.statSync(realTarget);
      if (!st.isFile() || st.size > MAX_STANDARD_REF_BYTES) {
        results.push({ id: item.id || item.relPath || '', path: safeLabel, status: 'remote-unverified', expectedSha, actualSha: '' });
        continue;
      }
    } catch {
      results.push({ id: item.id || item.relPath || '', path: safeLabel, status: 'remote-unverified', expectedSha, actualSha: '' });
      continue;
    }

    const displayPath = path.relative(matchedRoot, realTarget).split(path.sep).join('/') || safeLabel;
    try {
      const content = fs.readFileSync(realTarget);
      const actualSha = createHash('sha256').update(content).digest('hex');
      const shortMatch = expectedSha && (actualSha.startsWith(expectedSha) || actualSha === expectedSha);
      results.push({
        id: item.id || item.relPath || '',
        path: displayPath,
        status: !expectedSha ? 'present-no-hash' : (shortMatch ? 'ok' : 'drift'),
        expectedSha,
        actualSha: actualSha.slice(0, 16),
      });
    } catch {
      results.push({ id: item.id || item.relPath || '', path: safeLabel, status: 'remote-unverified', expectedSha, actualSha: '' });
    }
  }

  return {
    checked: results.length,
    driftCount: results.filter((r) => r.status === 'drift').length,
    remoteUnverifiedCount: results.filter((r) => r.status === 'remote-unverified').length,
    items: results,
    policyActive: Boolean(policy?.active),
  };
}
