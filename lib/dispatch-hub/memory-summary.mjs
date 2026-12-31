// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Hybrid L1 (zero-token local heuristic) + L2 (hash-cached local CLI/API)
// session memory summary generator. Stores cached digests strictly under
// $ORCHESTRA_KIT_HOME/telemetry/summaries/ without writing to ~/.agents/memory/.

import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { redact, safeText, sanitizeId } from './schema.mjs';
import { homeDir } from './store.mjs';

const PASS_ENV = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'ComSpec', 'COMSPEC',
  'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'USERNAME', 'USERDOMAIN',
  'APPDATA', 'LOCALAPPDATA', 'TEMP', 'TMP', 'TMPDIR', 'LANG', 'LC_ALL',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'ANTHROPIC_BASE_URL', 'OPENAI_BASE_URL',
  'ANTHROPIC_API_KEY', 'OPENAI_API_KEY',
];
const MAX_OUT_BYTES = 256 * 1024;
const DEFAULT_TIMEOUT_MS = 45_000;
const DEFAULT_PROVIDER_COOLDOWN_MS = 10 * 60 * 1000;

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
        // continue search
      }
    }
  }
  return null;
}

export function computeDigestHash(sessionSummary = {}, curatedItems = []) {
  const profileKeys = curatedItems
    .filter((c) => c.type === 'user' || c.type === 'feedback')
    .slice(0, 24)
    .map((c) => `${c.id}:${Math.trunc(c.updatedAtMs || 0)}`)
    .sort();
  const payload = {
    sessionId: sessionSummary.sessionId || '',
    captured: (sessionSummary.capturedEntries || []).slice(0, 20).map((e) => `${e.id}:${e.ts || ''}`),
    reads: (sessionSummary.referencedFiles || []).slice(0, 20),
    completedSteps: sessionSummary.completedSteps || 0,
    lastOutcome: safeText(sessionSummary.lastOutcome || '', 120),
    profileKeys,
  };
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 16);
}

export function buildLocalDigest(sessionSummary = {}, curatedItems = [], { contentHash = '', now = Date.now() } = {}) {
  const s = sessionSummary || {};
  const captured = Array.isArray(s.capturedEntries) ? s.capturedEntries : [];

  // Cluster & deduplicate inbox captures by normalized topic + project
  const clusters = new Map();
  for (const entry of captured) {
    const topic = safeText(entry.title || entry.project || 'Session note', 90);
    const key = `${topic.toLowerCase()}|${String(entry.project || '').toLowerCase()}`;
    const existing = clusters.get(key);
    if (existing) {
      if (existing.sourceIds.length < 5) existing.sourceIds.push(entry.id);
      continue;
    }
    clusters.set(key, {
      topic,
      detail: safeText(entry.preview || entry.title || '', 180),
      scope: 'inbox',
      sourceIds: [entry.id],
    });
  }

  for (const cmd of (s.memoryCommands || []).slice(-4)) {
    if (cmd.action === 'save' || cmd.action === 'propose') {
      clusters.set(`cmd:${cmd.action}:${cmd.at || clusters.size}`, {
        topic: `team-memory ${cmd.action}`,
        detail: safeText(cmd.detail || `Executed shared memory ${cmd.action}`, 160),
        scope: 'curated',
        sourceIds: [],
      });
    }
  }

  const recordedToMemory = [...clusters.values()].slice(0, 6);

  // Cross-agent handoff guidance bullets
  const guidance = [];
  if (s.title) guidance.push(safeText(`Current goal: ${s.title}`, 180));
  if (s.totalSteps) {
    const tailTitles = (s.completedTitles || []).slice(-3).join('; ');
    guidance.push(safeText(`Progress: ${s.completedSteps}/${s.totalSteps} done${tailTitles ? ` (${tailTitles})` : ''}`, 180));
  }
  if (s.skillsUsed?.length) guidance.push(safeText(`Skills applied: ${s.skillsUsed.slice(0, 6).join(', ')}`, 180));
  if (s.referencedFiles?.length) guidance.push(safeText(`Memories referenced (${s.referencedFiles.length}): ${s.referencedFiles.slice(0, 4).join(', ')}`, 180));
  if (s.lastOutcome) guidance.push(safeText(`Latest milestone: ${s.lastOutcome}`, 180));

  // User profile baseline (user/ + feedback/) + session signals
  const profileItems = curatedItems.filter((c) => c.type === 'user' || c.type === 'feedback');
  const roleTags = [];
  for (const it of profileItems.filter((c) => c.type === 'user').slice(0, 4)) {
    roleTags.push(safeText(it.title, 48));
  }
  const establishedPreferences = profileItems.slice(0, 5).map((it) => safeText(it.description ? `${it.title} — ${it.description}` : it.title, 120));

  const signals = [];
  for (const ask of (s.recentAsks || []).slice(-3)) signals.push(safeText(ask, 100));
  if (s.skillsUsed?.length && signals.length < 4) {
    signals.push(safeText(`Workflow skills: ${s.skillsUsed.slice(0, 4).join(', ')}`, 100));
  }

  return {
    version: 1,
    mode: 'local',
    provider: 'local-heuristic',
    generatedAt: new Date(now).toISOString(),
    contentHash: contentHash || computeDigestHash(s, curatedItems),
    recordedToMemory,
    crossAgentGuidance: guidance.slice(0, 5),
    userProfile: {
      roleTags,
      establishedPreferences,
      sessionSignals: signals.slice(0, 4),
    },
  };
}

function summaryCacheFile(home, sessionId) {
  const sid = sanitizeId(sessionId, 'default');
  return path.join(home, 'telemetry', 'summaries', `${sid}.json`);
}

export function readStoredSummary(home, sessionId) {
  try {
    const raw = JSON.parse(fs.readFileSync(summaryCacheFile(home, sessionId), 'utf8'));
    if (raw && raw.version === 1 && raw.contentHash) return raw;
  } catch {
    // missing or corrupt cache
  }
  return null;
}

export function loadCachedDigest(home, sessionId, expectedHash) {
  const cached = readStoredSummary(home, sessionId);
  if (!cached || cached.contentHash !== expectedHash) return null;
  return cached;
}

export function saveCachedDigest(home, sessionId, digest) {
  const file = summaryCacheFile(home, sessionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, `${JSON.stringify(digest, null, 2)}\n`, 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.writeFileSync(file, fs.readFileSync(tmp));
    fs.rmSync(tmp, { force: true });
  }
}

export function detectSummaryProviders(env = process.env, { resolve = resolveCommand, home = homeDir(env) } = {}) {
  const explicit = String(env.ORCHESTRA_KIT_SUMMARY_PROVIDER || '').trim().toLowerCase();
  if (explicit === 'none' || explicit === 'local' || explicit === 'off') {
    return [];
  }

  const list = [];
  const customFile = path.join(home, 'ai-summary.json');
  try {
    if (fs.existsSync(customFile)) {
      const cfg = JSON.parse(fs.readFileSync(customFile, 'utf8'));
      if (cfg && typeof cfg.endpoint === 'string' && cfg.endpoint.startsWith('http')) {
        list.push({ available: true, provider: 'custom-api', config: cfg });
      }
    }
  } catch {
    // ignore malformed custom config
  }

  const order = explicit && ['claude', 'codex', 'agy'].includes(explicit)
    ? [explicit]
    : ['claude', 'codex', 'agy'];
  for (const name of order) {
    const found = resolve(name, env);
    if (found) list.push({ available: true, provider: `${name}-cli`, cli: name, command: found });
  }
  return list;
}

export function detectSummaryProvider(env = process.env, { resolve = resolveCommand, home = homeDir(env) } = {}) {
  const list = detectSummaryProviders(env, { resolve, home });
  return list[0] || { available: false, provider: 'none' };
}

export function buildSummaryPrompt(sessionSummary = {}, curatedItems = [], { lang = 'zh' } = {}) {
  const s = sessionSummary || {};
  const languageHint = String(lang).toLowerCase().startsWith('zh') ? 'Simplified Chinese' : 'English';
  const profileItems = curatedItems
    .filter((c) => c.type === 'user' || c.type === 'feedback')
    .slice(0, 12)
    .map((c) => `- [${c.type}] ${c.title}: ${c.description}`);
  const captured = (s.capturedEntries || [])
    .slice(0, 12)
    .map((e, i) => `${i + 1}. (${e.id}) [${e.date}] ask: ${e.title} | note: ${e.preview}`);

  const raw = [
    `Analyze this coding session's shared-memory footprint and return ONLY a valid JSON object in ${languageHint} (no markdown commentary outside JSON).`,
    'Schema:',
    '{"recordedToMemory":[{"topic":"string","detail":"string","scope":"inbox|curated","sourceIds":["id"]}],"crossAgentGuidance":["string"],"userProfile":{"roleTags":["string"],"establishedPreferences":["string"],"sessionSignals":["string"]}}',
    '',
    'Rules:',
    '- Deduplicate repeated inbox captures into 2-5 concise items.',
    '- crossAgentGuidance: 2-4 concrete facts/constraints other coding agents (Codex, Claude Code, WorkBuddy) need when resuming or using shared memory.',
    '- userProfile: separate long-term preferences from new preferences/habits shown in this session.',
    '- Never include secrets or raw credentials.',
    '',
    `Session title: ${s.title || '(none)'}`,
    `Progress: ${s.completedSteps || 0}/${s.totalSteps || 0} (${(s.completedTitles || []).join('; ')})`,
    `Skills used: ${(s.skillsUsed || []).join(', ') || '(none)'}`,
    `Referenced memory files: ${(s.referencedFiles || []).join(', ') || '(none)'}`,
    `Recent asks: ${(s.recentAsks || []).slice(-4).join(' | ') || '(none)'}`,
    `Latest outcome: ${s.lastOutcome || '(none)'}`,
    '',
    'Captured session inbox notes:',
    captured.length ? captured.join('\n') : '(none)',
    '',
    'User long-term profile items (user/ & feedback/):',
    profileItems.length ? profileItems.join('\n') : '(none)',
  ].join('\n');

  return redact(raw).slice(0, 6000);
}

export function parseDigestJson(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;
  const fenced = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
  const candidate = fenced ? fenced[1].trim() : text;
  const start = candidate.indexOf('{');
  const end = candidate.lastIndexOf('}');
  if (start === -1 || end <= start) return null;

  let parsed;
  try {
    parsed = JSON.parse(candidate.slice(start, end + 1));
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;

  const recordedToMemory = (Array.isArray(parsed.recordedToMemory) ? parsed.recordedToMemory : [])
    .slice(0, 8)
    .map((x) => ({
      topic: safeText(x?.topic, 100),
      detail: safeText(x?.detail, 220),
      scope: x?.scope === 'curated' ? 'curated' : 'inbox',
      sourceIds: (Array.isArray(x?.sourceIds) ? x.sourceIds : []).slice(0, 6).map((id) => safeText(id, 180)).filter(Boolean),
    }))
    .filter((x) => x.topic || x.detail);

  const crossAgentGuidance = (Array.isArray(parsed.crossAgentGuidance) ? parsed.crossAgentGuidance : [])
    .slice(0, 6)
    .map((s) => safeText(s, 220))
    .filter(Boolean);

  const up = parsed.userProfile && typeof parsed.userProfile === 'object' ? parsed.userProfile : {};
  const strList = (arr, cap, max) => (Array.isArray(arr) ? arr : []).slice(0, cap).map((s) => safeText(s, max)).filter(Boolean);

  return {
    recordedToMemory,
    crossAgentGuidance,
    userProfile: {
      roleTags: strList(up.roleTags, 6, 48),
      establishedPreferences: strList(up.establishedPreferences, 6, 140),
      sessionSignals: strList(up.sessionSignals, 6, 140),
    },
  };
}

function buildSpawnSpec(cli, command, env) {
  let args;
  if (cli === 'claude') args = ['-p', '--output-format', 'text', '--tools', ''];
  else if (cli === 'codex') args = ['exec', '--sandbox', 'read-only', '--skip-git-repo-check', '-'];
  else args = ['-p'];

  if (process.platform === 'win32' && /\.(cmd|bat)$/i.test(command)) {
    const line = [command, ...args].map((a) => `"${a}"`).join(' ');
    return { file: env.ComSpec || 'cmd.exe', args: ['/d', '/s', '/c', `"${line}"`], options: { windowsVerbatimArguments: true, windowsHide: true } };
  }
  return { file: command, args, options: {} };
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
    try { child.kill('SIGKILL'); } catch {}
  }
}

export async function defaultSummaryRunner(providerSpec, prompt, { env = process.env, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (providerSpec.provider === 'custom-api') {
    const cfg = providerSpec.config;
    const apiKey = cfg.apiKeyEnv ? env[cfg.apiKeyEnv] || '' : '';
    const res = await fetch(cfg.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
      },
      body: JSON.stringify({
        model: cfg.model || 'gpt-4o-mini',
        messages: [{ role: 'user', content: prompt }],
        temperature: 0.2,
      }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const data = await res.json();
    return data?.choices?.[0]?.message?.content || data?.text || '';
  }

  const childEnv = {};
  for (const k of PASS_ENV) if (env[k] !== undefined) childEnv[k] = env[k];
  childEnv.ORCHESTRA_KIT_NO_AUTO_PANEL = '1';
  childEnv.ORCHESTRA_KIT_NO_TELEMETRY = '1';
  childEnv.ORCHESTRA_KIT_NO_AUTO_PROMOTE = '1';
  childEnv.ORCHESTRA_KIT_NO_SCHEDULER = '1';
  const spec = buildSpawnSpec(providerSpec.cli, providerSpec.command, childEnv);

  return new Promise((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let done = false;
    const child = spawn(spec.file, spec.args, {
      cwd: os.tmpdir(),
      env: childEnv,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
      ...spec.options,
    });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      killTree(child);
      reject(new Error('AI summary timed out'));
    }, timeoutMs);

    child.stdout.on('data', (b) => { if (stdout.length < MAX_OUT_BYTES) stdout += b.toString('utf8'); });
    child.stderr.on('data', (b) => { if (stderr.length < 16384) stderr += b.toString('utf8'); });
    child.stdin.on('error', () => {});
    child.stdin.end(prompt);
    child.on('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (code !== 0) reject(new Error(stderr.trim().slice(0, 200) || `CLI exited ${code}`));
      else resolve(stdout);
    });
  });
}

export function createSummaryService({
  env = process.env,
  home = homeDir(env),
  runner = null,
  resolve = resolveCommand,
  now = () => Date.now(),
  providerCooldownMs = DEFAULT_PROVIDER_COOLDOWN_MS,
} = {}) {
  const inFlight = new Map();
  const providerCooldownUntil = new Map();
  let providerCache = null;

  function getProviders() {
    if (runner) return [{ available: true, provider: 'custom-runner' }];
    if (!providerCache) providerCache = detectSummaryProviders(env, { resolve, home });
    return providerCache;
  }

  function getProvider() {
    const list = getProviders();
    return list[0] || { available: false, provider: 'none' };
  }

  function isProviderCoolingDown(providerKey) {
    return now() < (providerCooldownUntil.get(providerKey) || 0);
  }

  function allProvidersCoolingDown(list) {
    return list.length > 0 && list.every((c) => isProviderCoolingDown(c.provider));
  }

  function nextRetryAfterMs(list) {
    let minWait = Infinity;
    const current = now();
    for (const c of list) {
      const wait = (providerCooldownUntil.get(c.provider) || 0) - current;
      if (wait > 0 && wait < minWait) minWait = wait;
    }
    return Number.isFinite(minWait) ? Math.max(0, minWait) : 0;
  }

  function getDigest(sessionSummary, curatedItems = []) {
    const sid = sessionSummary?.sessionId || 'default';
    const contentHash = computeDigestHash(sessionSummary, curatedItems);
    const prov = getProvider();
    const cooling = prov.available && allProvidersCoolingDown(getProviders());
    const cached = loadCachedDigest(home, sid, contentHash);
    if (cached) {
      return {
        ...cached,
        aiAvailable: prov.available,
        aiCoolingDown: cooling,
        providerName: prov.provider,
        inFlight: inFlight.has(sid),
      };
    }
    const local = buildLocalDigest(sessionSummary, curatedItems, { contentHash, now: now() });
    return {
      ...local,
      aiAvailable: prov.available,
      aiCoolingDown: cooling,
      providerName: prov.provider,
      inFlight: inFlight.has(sid),
    };
  }

  async function generateAiDigest(sessionSummary, curatedItems = [], { force = false, lang = 'zh' } = {}) {
    const sid = sessionSummary?.sessionId || 'default';
    const contentHash = computeDigestHash(sessionSummary, curatedItems);
    const prov = getProvider();

    if (!force) {
      const hit = loadCachedDigest(home, sid, contentHash);
      if (hit) {
        return {
          ok: true,
          cached: true,
          digest: {
            ...hit,
            aiAvailable: prov.available,
            aiCoolingDown: prov.available && allProvidersCoolingDown(getProviders()),
            providerName: prov.provider,
            inFlight: false,
          },
        };
      }
    }

    if (!prov.available) {
      const local = buildLocalDigest(sessionSummary, curatedItems, { contentHash, now: now() });
      return {
        ok: false,
        fallback: true,
        reason: 'no local AI CLI available',
        digest: { ...local, aiAvailable: false, aiCoolingDown: false, providerName: 'none', inFlight: false },
      };
    }

    if (inFlight.has(sid)) return inFlight.get(sid);

    const candidates = getProviders();
    if (!force) {
      const activeCandidates = candidates.filter((c) => !isProviderCoolingDown(c.provider));
      if (activeCandidates.length === 0) {
        const local = buildLocalDigest(sessionSummary, curatedItems, { contentHash, now: now() });
        return {
          ok: false,
          fallback: true,
          cooldown: true,
          retryAfterMs: nextRetryAfterMs(candidates),
          reason: 'AI summary provider cooling down after recent failure (click Regenerate to retry)',
          digest: { ...local, aiAvailable: prov.available, aiCoolingDown: true, providerName: prov.provider, inFlight: false },
        };
      }
    }

    const job = (async () => {
      const candidatesToTry = force ? candidates : candidates.filter((c) => !isProviderCoolingDown(c.provider));
      let lastErr = null;
      try {
        const prompt = buildSummaryPrompt(sessionSummary, curatedItems, { lang });
        const execRunner = runner || ((spec, p) => defaultSummaryRunner(spec, p, { env }));
        for (const candidate of candidatesToTry) {
          try {
            const rawOut = await execRunner(candidate, prompt);
            const parsed = parseDigestJson(rawOut);
            if (!parsed) throw new Error('invalid JSON output from summary provider');

            providerCooldownUntil.delete(candidate.provider);
            const digest = {
              version: 1,
              mode: 'ai',
              provider: candidate.provider,
              generatedAt: new Date(now()).toISOString(),
              contentHash,
              ...parsed,
            };
            saveCachedDigest(home, sid, digest);
            return {
              ok: true,
              cached: false,
              digest: { ...digest, aiAvailable: true, aiCoolingDown: false, providerName: candidate.provider, inFlight: false },
            };
          } catch (err) {
            lastErr = err;
            if (providerCooldownMs > 0) {
              providerCooldownUntil.set(candidate.provider, now() + providerCooldownMs);
            }
          }
        }
        const local = buildLocalDigest(sessionSummary, curatedItems, { contentHash, now: now() });
        return {
          ok: false,
          fallback: true,
          reason: safeText(lastErr?.message || 'summary failed', 140),
          digest: {
            ...local,
            aiAvailable: prov.available,
            aiCoolingDown: allProvidersCoolingDown(candidates),
            providerName: prov.provider,
            inFlight: false,
          },
        };
      } finally {
        inFlight.delete(sid);
      }
    })();

    inFlight.set(sid, job);
    return job;
  }

  return { getDigest, generateAiDigest, getProvider };
}
