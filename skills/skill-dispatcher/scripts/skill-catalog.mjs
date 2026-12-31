#!/usr/bin/env node
// skill-catalog.mjs - host-adaptive local skill discovery, catalog caching,
// subtask splitting, on-topic scoring, and local routing override management.
//
// Dependency-free (node: builtins only). Run with --help for details.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// Hard minimum shared by every script in these skills. Recommended: 24.
export const MIN_NODE_MAJOR = 22;
if (Number(process.versions.node.split('.')[0]) < MIN_NODE_MAJOR) {
  console.error(`skill-catalog.mjs: Node.js >= ${MIN_NODE_MAJOR} is required (found v${process.versions.node}). ` +
    'Use Node.js 22 or newer: a version the project pins or nvm already has (`nvm use <version>`), else install 24 with nvm (`nvm install 24 && nvm use 24`).');
  process.exit(1);
}

export const SCHEMA = 1;
export const DEFAULT_MAX_AGE_HOURS = 24;
export const CATALOG_JSON = 'skill-catalog.json';
export const CATALOG_MD = 'skill-catalog.md';
export const CONFIG_FILE = 'skill-catalog-config.json';
export const OVERRIDES_FILE = 'skill-routing-overrides.json';

const HOST_SCOPE_RE = /^[a-z0-9._-]+$/;
const SELF_SKILLS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const KEY_PAT = /\b([A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*_(?:API_KEY|TOKEN|APP_SECRET|SECRET_KEY|APPKEY|ACCESS_KEY))\b/g;
const KEY_IGNORE = new Set(['PAGE_TOKEN', 'NEXT_TOKEN', 'CSRF_TOKEN', 'SESSION_TOKEN', 'ACCESS_TOKEN']);
const TRIGGER_PAT = /(?:Use when|Trigger(?:s)?|Keywords?|When to use|\u89e6\u53d1\u8bcd|\u89e6\u53d1\u573a\u666f|\u5173\u952e\u8bcd)[:\uff1a]?\s*([^\n.\u3002]+)/gi;
const QUOTE_PAT = /["\u201c\u300c]([^"\u201d\u300d]{2,32})["\u201d\u300d]/g;

// Domain categories using ASCII + Unicode-escaped CJK terms so scripts remain ASCII-clean.
export const CATEGORIES = [
  ['clinical-medical', ['clinical', 'icd', 'drg', 'dip', 'medical', 'ehr', 'fhir', 'diagnosis', '\u4e34\u5e8a', '\u75c5\u6848', '\u533b\u4fdd', '\u836f\u54c1', '\u8bca\u65ad', '\u75c5\u5386']],
  ['biomedical-research', ['biomedical', 'pubmed', 'guideline', 'clinical trial', 'drug', 'disease', 'literature', 'imaging', 'tooluniverse', '\u751f\u7269\u533b\u5b66', '\u6587\u732e', '\u6307\u5357', '\u4e34\u5e8a\u8bd5\u9a8c']],
  ['product', ['prd', 'roadmap', 'competitor', 'experiment', 'a/b', 'tracking', 'analytics', 'postmortem', 'prioritization', 'prototype', 'pm-', '\u9700\u6c42', '\u7ade\u54c1', '\u8def\u7ebf\u56fe', '\u57cb\u70b9', '\u4f18\u5148\u7ea7', '\u590d\u76d8']],
  ['strategy', ['strategy', 'business', 'architecture', 'rfp', 'proposal', 'bid', 'roi', 'tco', 'stakeholder', 'decision', 'research', '\u6218\u7565', '\u5546\u4e1a', '\u65b9\u6848', '\u6807\u4e66', '\u6295\u6807', '\u8c03\u7814', '\u51b3\u7b56']],
  ['content-writing', ['writing', 'article', 'blog', 'translate', 'translation', 'factcheck', 'humanize', 'wechat', '\u516c\u4f17\u53f7', '\u5199\u4f5c', '\u6587\u7ae0', '\u7ffb\u8bd1', '\u6da6\u8272', '\u67e5\u8bc1']],
  ['visual-design', ['design', 'poster', 'diagram', 'infographic', 'cover', 'illustration', 'frontend', 'ui', 'video', 'image', 'svg', 'pptx', 'slide', 'ppt', '\u914d\u56fe', '\u5c01\u9762', '\u6d77\u62a5', '\u8bbe\u8ba1', '\u67b6\u6784\u56fe', '\u53e3\u64ad', '\u89c6\u9891']],
  ['office-docs', ['docx', 'word', 'pdf', 'excel', 'xlsx', 'csv', 'markdown', 'meeting', 'notes', 'docs', '\u6587\u6863', '\u8868\u683c', '\u4f1a\u8bae\u7eaa\u8981', '\u8d44\u6599\u6574\u7406']],
  ['engineering', ['code', 'codebase', 'debug', 'bug', 'test', 'tdd', 'git', 'github', 'api', 'mcp', 'deploy', 'refactor', 'review', 'skill', 'subagent', 'worktree', 'plugin', 'hook', '\u4ee3\u7801', '\u6d4b\u8bd5', '\u8c03\u8bd5', '\u90e8\u7f72']],
  ['browser-automation', ['browser', 'playwright', 'automation', 'scrape', 'crawl', 'computer use', 'devtools', '\u6d4f\u89c8\u5668', '\u81ea\u52a8\u5316', '\u6293\u53d6', '\u684c\u9762']],
];

const GENERIC_TERMS = new Set([
  'manage', 'management', 'design', 'analyze', 'analysis', 'develop', 'tool', 'tools', 'doc', 'docs',
  'content', 'data', 'optimize', 'platform', 'system', 'plan', 'generate', 'process', 'use', 'user',
  'skill', 'skills', 'agent', 'agents', 'help', 'make', 'create', 'write', 'with', 'for', 'the', 'and',
  '\u7ba1\u7406', '\u8bbe\u8ba1', '\u5206\u6790', '\u5f00\u53d1', '\u5de5\u5177', '\u6587\u6863',
  '\u5185\u5bb9', '\u6570\u636e', '\u4f18\u5316', '\u5e73\u53f0', '\u7cfb\u7edf', '\u65b9\u6848',
  '\u751f\u6210', '\u5904\u7406', '\u4f7f\u7528', '\u7528\u6237', '\u6280\u80fd', '\u5e2e\u52a9',
]);

const FILLER_RE = /\b(please|help|me|make|create|write|build|do|a|an|the|for|with|and|then)\b|\u5e2e\u6211|\u5e2e\u5fd9|\u8bf7\u4f60|\u8bf7|\u7ed9\u6211|\u9ebb\u70e6|\u505a\u4e00\u4e2a|\u505a\u4e2a|\u505a\u4e00\u4efd|\u4e00\u4e2a|\u4e00\u4efd|\u8fd9\u4efd|\u8fd9\u4e2a|\u90a3\u4efd|\u90a3\u4e2a|\u6211\u4eec|\u6211\u7684|\u4e00\u4e0b|\u7684|\u4e86|\u628a|\u7ed9/gi;
const SPLIT_RE = /\s*(?:\band\s+then\b|\bthen\b|\band\s+also\b|\bplus\b|\u4ee5\u53ca|\u5e76\u4e14|\u7136\u540e|\u518d|\u8fd8\u6709|\u52a0\u4e0a|[\uff0c,;\uff1b\u3001+\uff0b])\s*|\s+(?:\band\b|\u548c|\u53ca|\u4e0e|\u5e76)\s+/i;

export const USAGE = `skill-catalog.mjs - host-adaptive skill scanner, catalog cache, and subtask router.

Usage:
  skill-catalog.mjs ensure       [--host <scope>] [--root <project>] [--refresh] [--max-age-hours <n>] [--extra-root <dir>] [--json]
  skill-catalog.mjs scan         [--host <scope>] [--root <project>] [--extra-root <dir>] [--json]
  skill-catalog.mjs status       [--host <scope>] [--root <project>] [--json]
  skill-catalog.mjs list         [--host <scope>] [--category <cat>] [--availability <active|host-available|extra-available|all>] [--json]
  skill-catalog.mjs route        [--host <scope>] --query "<text>" [--subtasks "a|b"] [--top <n>] [--root <project>] [--extra-root <dir>] [--json]
  skill-catalog.mjs import-rules --from <routing-index.md> [--out <overrides.json>] [--json]
  skill-catalog.mjs config-roots (--show | --add <dir> | --remove <dir>) [--json]

Storage:
  Global catalog & config: $ORCHESTRA_KIT_HOME or ~/.orchestra-kit/
  Extra scan roots (opt-in): --extra-root, env SKILL_CATALOG_EXTRA_DIRS / SKILLS_HUB_DIR, or skill-catalog-config.json

Exit codes: 0 ok; 1 usage error; 2 missing/unreadable input.
`;

export class UsageError extends Error {}

export function homeDir(env = process.env) {
  return env.HOME || env.USERPROFILE || os.homedir();
}

export function stateDir(env = process.env) {
  if (env.ORCHESTRA_KIT_HOME) return path.resolve(env.ORCHESTRA_KIT_HOME);
  return path.join(homeDir(env), '.orchestra-kit');
}

export function detectHostScope(env = process.env, explicitHost = '') {
  const raw = String(explicitHost || env.ORCHESTRA_KIT_HOST_SCOPE || '').trim().toLowerCase();
  if (raw && HOST_SCOPE_RE.test(raw)) return raw;
  if (env.ZCODE_HOME || env.ZCODE_PROJECT_DIR || env.ZCODE_SESSION_ID) return 'zcode';
  if (env.CODEX_HOME || env.CODEX_THREAD_ID || env.CODEX_SANDBOX) return 'codex';
  if (env.DSH_HOME || env.DSH_PROFILE || env.DSH_SESSION_ID) return 'dsh';
  if (env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT) return 'claude';
  if (env.ANTIGRAVITY_AGENT || env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_LS_ADDRESS) return 'antigravity';
  return '';
}

export function catalogPathsForHost(dir, hostScope = '') {
  const raw = String(hostScope || '').trim().toLowerCase();
  const safe = raw && HOST_SCOPE_RE.test(raw) ? raw : '';
  if (safe) {
    return {
      jsonFile: path.join(dir, `skill-catalog.${safe}.json`),
      mdFile: path.join(dir, `skill-catalog.${safe}.md`),
    };
  }
  return {
    jsonFile: path.join(dir, CATALOG_JSON),
    mdFile: path.join(dir, CATALOG_MD),
  };
}

function isPathInside(targetPath, parentDir) {
  if (!targetPath || !parentDir) return false;
  let target = path.resolve(targetPath);
  let parent = path.resolve(parentDir);
  if (process.platform === 'win32') {
    target = target.toLowerCase();
    parent = parent.toLowerCase();
  }
  const rel = path.relative(parent, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function compareSemverDesc(a, b) {
  const pa = String(a).split(/[^0-9]+/).filter(Boolean).map(Number);
  const pb = String(b).split(/[^0-9]+/).filter(Boolean).map(Number);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return db - da;
  }
  return String(b).localeCompare(String(a));
}

function listCachePluginSkillDirs(cacheRoot, tierPrefix) {
  const found = [];
  if (!isDir(cacheRoot)) return found;
  try {
    for (const mkt of fs.readdirSync(cacheRoot, { withFileTypes: true })) {
      if (!mkt.isDirectory() && !mkt.isSymbolicLink()) continue;
      const mktDir = path.join(cacheRoot, mkt.name);
      let plugins = [];
      try { plugins = fs.readdirSync(mktDir, { withFileTypes: true }); } catch { continue; }
      for (const plugin of plugins) {
        if (!plugin.isDirectory() && !plugin.isSymbolicLink()) continue;
        const pluginDir = path.join(mktDir, plugin.name);
        let vers = [];
        try {
          vers = fs.readdirSync(pluginDir, { withFileTypes: true })
            .filter((e) => e.isDirectory() || e.isSymbolicLink())
            .map((e) => e.name)
            .sort(compareSemverDesc);
        } catch {
          continue;
        }
        const directSkills = path.join(pluginDir, 'skills');
        if (vers.length > 0) {
          for (const ver of vers) {
            const verSkills = path.join(pluginDir, ver, 'skills');
            if (isDir(verSkills)) {
              found.push({ path: verSkills, sourceTier: `${tierPrefix}:${plugin.name}` });
              break;
            }
          }
        } else if (isDir(directSkills)) {
          found.push({ path: directSkills, sourceTier: `${tierPrefix}:${plugin.name}` });
        }
      }
    }
  } catch {
    // fail open if cache dir unreadable
  }
  return found;
}

function discoverHostPluginSkillDirs(host, home, env = process.env) {
  const found = [];
  const safeAdd = (dir, sourceTier) => {
    if (dir && isDir(dir)) found.push({ path: dir, sourceTier });
  };
  try {
    if (host === 'antigravity') {
      const disabledPlugins = readDisabledPlugins(home);
      const pluginsRoot = path.join(home, '.gemini', 'config', 'plugins');
      if (isDir(pluginsRoot)) {
        const cfgPlugins = readJsonSafe(path.join(home, '.gemini', 'config', 'config.json'), {})?.plugins;
        for (const entry of fs.readdirSync(pluginsRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          if (disabledPlugins.has(entry.name)) continue;
          const manifest = readJsonSafe(path.join(pluginsRoot, entry.name, 'plugin.json'), null);
          if (manifest?.disabled === true && !cfgPlugins?.[entry.name]?.enabled) continue;
          safeAdd(path.join(pluginsRoot, entry.name, 'skills'), `plugin:${entry.name}`);
        }
      }
    } else if (host === 'zcode') {
      const zHome = env.ZCODE_HOME ? path.resolve(env.ZCODE_HOME) : path.join(home, '.zcode');
      const wsDir = path.join(zHome, 'plugin-workspace');
      if (isDir(wsDir)) {
        for (const entry of fs.readdirSync(wsDir, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          safeAdd(path.join(wsDir, entry.name, 'skills'), `plugin:${entry.name}`);
        }
      }
      const reg = readJsonSafe(path.join(zHome, 'cli', 'plugins', 'installed_plugins.json'), null);
      const pluginsObj = reg?.plugins && typeof reg.plugins === 'object' ? reg.plugins : {};
      for (const [key, list] of Object.entries(pluginsObj)) {
        const pluginName = key.split('@')[0] || key;
        const items = Array.isArray(list) ? list : [list];
        for (const item of items) {
          if (item && typeof item.installPath === 'string') {
            safeAdd(path.join(item.installPath, 'skills'), `plugin:${pluginName}`);
          }
        }
      }
    } else if (host === 'codex') {
      const codexHome = env.CODEX_HOME ? path.resolve(env.CODEX_HOME) : path.join(home, '.codex');
      found.push(...listCachePluginSkillDirs(path.join(codexHome, 'plugins', 'cache'), 'plugin'));
      const localPlugins = path.join(home, 'plugins');
      if (isDir(localPlugins)) {
        for (const entry of fs.readdirSync(localPlugins, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          safeAdd(path.join(localPlugins, entry.name, 'skills'), `plugin:${entry.name}`);
        }
      }
    } else if (host === 'dsh') {
      const dshHome = env.DSH_HOME ? path.resolve(env.DSH_HOME) : path.join(home, '.dsh');
      const profilesDir = path.join(dshHome, 'profiles');
      if (isDir(profilesDir)) {
        const activeProf = env.DSH_PROFILE ? String(env.DSH_PROFILE).trim() : '';
        const profiles = fs.readdirSync(profilesDir, { withFileTypes: true })
          .filter((e) => e.isDirectory() || e.isSymbolicLink())
          .map((e) => e.name)
          .sort((a, b) => (a === activeProf ? -1 : b === activeProf ? 1 : a.localeCompare(b)));
        for (const prof of profiles) {
          const nmDir = path.join(profilesDir, prof, 'node_modules');
          if (!isDir(nmDir)) continue;
          try {
            for (const entry of fs.readdirSync(nmDir, { withFileTypes: true })) {
              if (!entry.name.startsWith('dsh-plugin-')) continue;
              if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
              safeAdd(path.join(nmDir, entry.name, 'skills'), `plugin:${entry.name}`);
            }
          } catch {
            // ignore unreadable profile node_modules
          }
        }
      }
    } else if (host === 'claude') {
      found.push(...listCachePluginSkillDirs(path.join(home, '.claude', 'plugins', 'cache'), 'plugin'));
    } else if (host === 'workbuddy') {
      found.push(...listCachePluginSkillDirs(path.join(home, '.workbuddy', 'plugins', 'cache'), 'plugin'));
    } else if (host === 'cursor') {
      const localDir = path.join(home, '.cursor', 'plugins', 'local');
      if (isDir(localDir)) {
        for (const entry of fs.readdirSync(localDir, { withFileTypes: true })) {
          if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
          safeAdd(path.join(localDir, entry.name, 'skills'), `plugin:${entry.name}`);
        }
      }
      found.push(...listCachePluginSkillDirs(path.join(home, '.cursor', 'plugins', 'cache'), 'plugin'));
    }
  } catch {
    // fail open if host plugin directory unreadable
  }
  return found;
}

export function readJsonSafe(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function parseFrontmatter(raw) {
  const text = String(raw ?? '').replace(/\r\n/g, '\n');
  const m = text.match(/^\s*---\n([\s\S]*?)\n---\n?/);
  if (!m) return { data: {}, body: text };
  const data = {};
  let currentKey = null;
  let blockMode = null;
  let buf = [];
  const flush = () => {
    if (!currentKey) return;
    if (blockMode === '>') data[currentKey] = buf.join(' ').replace(/\s+/g, ' ').trim();
    else if (blockMode === '|') data[currentKey] = buf.join('\n').trim();
    else if (buf.length && typeof data[currentKey] !== 'object') data[currentKey] = buf.join(' ').trim();
    currentKey = null;
    blockMode = null;
    buf = [];
  };
  for (const line of m[1].split('\n')) {
    const top = line.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (top && !/^\s/.test(line)) {
      flush();
      const [, k, vRaw] = top;
      const v = vRaw.trim();
      if (v === '|' || v === '|-' || v === '>' || v === '>-') {
        currentKey = k;
        blockMode = v[0];
        buf = [];
      } else if (v === '') {
        data[k] = {};
        currentKey = k;
      } else {
        data[k] = unquote(v);
      }
      continue;
    }
    const nested = line.match(/^\s+([A-Za-z0-9_-]+):\s*(.*)$/);
    if (currentKey && !blockMode && nested && typeof data[currentKey] === 'object') {
      data[currentKey][nested[1]] = unquote(nested[2]);
    } else if (currentKey && (blockMode || /^\s+/.test(line))) {
      buf.push(line.trim());
    }
  }
  flush();
  return { data, body: text.slice(m[0].length) };
}

function unquote(v) {
  const t = String(v || '').trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) return t.slice(1, -1);
  return t;
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return path.resolve(p);
  }
}

function readConfig(env = process.env) {
  const file = path.join(stateDir(env), CONFIG_FILE);
  const cfg = readJsonSafe(file, {});
  return {
    file,
    extraRoots: Array.isArray(cfg?.extraRoots) ? cfg.extraRoots.map((x) => String(x)).filter(Boolean) : [],
  };
}

function readDisabledPlugins(home) {
  const cfg = readJsonSafe(path.join(home, '.gemini', 'config', 'config.json'), {});
  const out = new Set();
  if (cfg?.plugins && typeof cfg.plugins === 'object') {
    for (const [dir, state] of Object.entries(cfg.plugins)) {
      if (state && state.enabled === false) out.add(dir);
    }
  }
  return out;
}

export function discoverSkillRoots({ root = process.cwd(), env = process.env, extraRoots = [], hostScope = '' } = {}) {
  const projectRoot = path.resolve(root);
  const home = homeDir(env);
  const cfg = readConfig(env);
  const activeHost = detectHostScope(env, hostScope);
  const roots = [];
  const seen = new Set();

  const addRoot = (dir, sourceTier, availability, priority) => {
    if (!dir) return;
    const resolved = path.resolve(dir);
    const key = resolved.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    roots.push({ path: resolved, sourceTier, availability, priority });
  };

  // 1. Workspace project-level skills (highest priority)
  for (const sub of ['.agents/skills', '.agent/skills', '.claude/skills', '.codex/skills', '.zcode/skills', '.dsh/skills']) {
    addRoot(path.join(projectRoot, sub), 'workspace', 'active', 1);
  }

  // 2. Active host plugins (prefer the running plugin's own skills/, then active host plugin dirs)
  if (env.ORCHESTRA_KIT_PLUGIN_ROOT) {
    const explicitSkills = path.join(path.resolve(env.ORCHESTRA_KIT_PLUGIN_ROOT), 'skills');
    if (isDir(explicitSkills)) addRoot(explicitSkills, 'plugin:orchestra-kit', 'active', 2);
  } else if (isDir(SELF_SKILLS_DIR) && isPathInside(SELF_SKILLS_DIR, home)) {
    addRoot(SELF_SKILLS_DIR, 'plugin:orchestra-kit', 'active', 2);
  }

  if (activeHost && activeHost !== 'antigravity') {
    for (const p of discoverHostPluginSkillDirs(activeHost, home, env)) {
      addRoot(p.path, p.sourceTier, 'active', 2);
    }
  } else {
    for (const p of discoverHostPluginSkillDirs('antigravity', home, env)) {
      addRoot(p.path, p.sourceTier, 'active', 2);
    }
  }

  // 3. Active host user global skills
  if (!activeHost || activeHost === 'antigravity') {
    addRoot(path.join(home, '.gemini', 'config', 'skills'), 'agy-user', 'active', 3);
  } else {
    const hostUserDirs = {
      zcode: [env.ZCODE_HOME ? path.join(env.ZCODE_HOME, 'skills') : '', path.join(home, '.zcode', 'skills')],
      codex: [env.CODEX_HOME ? path.join(env.CODEX_HOME, 'skills') : '', path.join(home, '.codex', 'skills')],
      dsh: [env.DSH_HOME ? path.join(env.DSH_HOME, 'skills') : '', path.join(home, '.dsh', 'skills')],
      claude: [path.join(home, '.claude', 'skills')],
      workbuddy: [path.join(home, '.workbuddy', 'skills')],
      cursor: [path.join(home, '.cursor', 'skills')],
      kimi: [path.join(home, '.kimi-code', 'skills')],
      kun: [path.join(home, '.kun', 'skills')],
    };
    for (const dir of hostUserDirs[activeHost] || []) {
      if (dir) addRoot(dir, `${activeHost}-user`, 'active', 3);
    }
  }

  // 4. Standard cross-agent shared skills (~/.agents/skills)
  addRoot(path.join(home, '.agents', 'skills'), 'agents-shared', 'active', 4);

  // 5. Companion hosts & non-active host plugins on this machine (host-available)
  if (activeHost && activeHost !== 'antigravity') {
    for (const p of discoverHostPluginSkillDirs('antigravity', home, env)) {
      addRoot(p.path, p.sourceTier, 'host-available', 5);
    }
    addRoot(path.join(home, '.gemini', 'config', 'skills'), 'agy-user', 'host-available', 5);
  }

  const inAgy = activeHost === 'antigravity' || Boolean(env.ANTIGRAVITY_AGENT || env.ANTIGRAVITY_CONVERSATION_ID || env.ANTIGRAVITY_LS_ADDRESS);
  const inCodex = activeHost === 'codex' || Boolean(env.CODEX_HOME || env.CODEX_THREAD_ID || env.CODEX_SANDBOX);
  const inZcode = activeHost === 'zcode' || Boolean(env.ZCODE_HOME || env.ZCODE_PROJECT_DIR || env.ZCODE_SESSION_ID);
  const inDsh = activeHost === 'dsh' || Boolean(env.DSH_HOME || env.DSH_PROFILE || env.DSH_SESSION_ID);
  const inClaude = activeHost === 'claude' || Boolean(env.CLAUDECODE || env.CLAUDE_CODE_ENTRYPOINT);

  addRoot(
    path.join(home, '.gemini', 'antigravity', 'builtin', 'skills'),
    'agy-builtin',
    inAgy ? 'active' : 'host-available',
    5,
  );
  if (env.CODEX_HOME) addRoot(path.join(env.CODEX_HOME, 'skills'), 'codex-user', 'active', 5);
  if (env.ZCODE_HOME) addRoot(path.join(env.ZCODE_HOME, 'skills'), 'zcode-user', 'active', 5);
  if (env.DSH_HOME) addRoot(path.join(env.DSH_HOME, 'skills'), 'dsh-user', 'active', 5);

  for (const [sub, tier, isActive] of [
    ['.claude/skills', 'claude-user', inClaude],
    ['.codex/skills', 'codex-user', inCodex],
    ['.zcode/skills', 'zcode-user', inZcode],
    ['.dsh/skills', 'dsh-user', inDsh],
    ['.workbuddy/skills', 'workbuddy-user', activeHost === 'workbuddy'],
    ['.cursor/skills', 'cursor-user', activeHost === 'cursor'],
    ['.kimi-code/skills', 'kimi-user', activeHost === 'kimi'],
    ['.kun/skills', 'kun-user', activeHost === 'kun'],
    ['.grok/skills', 'grok-user', false],
    ['.opencode/skills', 'opencode-user', false],
  ]) {
    addRoot(path.join(home, sub), tier, isActive ? 'active' : 'host-available', 5);
  }

  // 6. Opt-in extra roots (CLI --extra-root, env SKILL_CATALOG_EXTRA_DIRS / SKILLS_HUB_DIR, config)
  const envExtras = [
    ...(env.SKILL_CATALOG_EXTRA_DIRS ? String(env.SKILL_CATALOG_EXTRA_DIRS).split(path.delimiter) : []),
    ...(env.SKILLS_HUB_DIR ? [String(env.SKILLS_HUB_DIR)] : []),
  ];
  for (const dir of [...extraRoots, ...envExtras, ...cfg.extraRoots]) {
    const trimmed = String(dir || '').trim();
    if (trimmed) addRoot(trimmed, 'extra-root', 'extra-available', 6);
  }

  return roots;
}

export function extractTriggers(desc) {
  const out = [];
  const text = String(desc || '');
  for (const m of text.matchAll(TRIGGER_PAT)) {
    for (const part of m[1].split(/[\u3001\uff0c,;\uff1b/]\s*/)) out.push(part);
  }
  for (const m of text.matchAll(QUOTE_PAT)) out.push(m[1]);
  const seen = new Set();
  const res = [];
  for (const raw of out) {
    const t = raw.trim().replace(/^[.\u3002\s"'\u201c\u201d]+|[.\u3002\s"'\u201c\u201d]+$/g, '');
    if (t.length >= 2 && t.length <= 36 && !seen.has(t.toLowerCase())) {
      seen.add(t.toLowerCase());
      res.push(t);
    }
  }
  if (res.length === 0 && text) {
    const first = text.split(/[.\u3002!\uff01\n]/)[0] || '';
    for (const part of first.split(/[\u3001\uff0c,;\uff1b()\uff08\uff09:\uff1a]|\s+or\s+|\s+and\s+|\u6216|\u548c|\u53ca/)) {
      const cleaned = part.trim().replace(/^(?:Use when|When|Use this skill when|\u5f53\u7528\u6237|\u7528\u6237|\u9700\u8981|\u7528\u4e8e)\s*/i, '').trim();
      if (cleaned.length >= 2 && cleaned.length <= 28 && !seen.has(cleaned.toLowerCase())) {
        seen.add(cleaned.toLowerCase());
        res.push(cleaned);
      }
    }
  }
  return res.slice(0, 12);
}

export function classifyCategory(name, desc) {
  const text = `${name} ${desc}`.toLowerCase();
  let best = 'general';
  let bestScore = 0;
  for (const [cat, words] of CATEGORIES) {
    let s = 0;
    for (const w of words) {
      const wl = w.toLowerCase();
      if (/^[a-z0-9 /\-]+$/.test(wl)) {
        const re = new RegExp(`(?<![a-z0-9])${escapeRe(wl)}(?![a-z0-9])`);
        if (re.test(text)) s += 1;
      } else if (text.includes(wl)) {
        s += 1;
      }
    }
    if (s > bestScore) {
      best = cat;
      bestScore = s;
    }
  }
  return best;
}

export function extractRequiredKeys(body, env = process.env) {
  const keys = new Set();
  for (const m of String(body || '').matchAll(KEY_PAT)) {
    if (!KEY_IGNORE.has(m[1])) keys.add(m[1]);
  }
  const sorted = [...keys].sort();
  return {
    requiredEnvKeys: sorted,
    missingKeys: sorted.filter((k) => !env[k]),
  };
}

function escapeRe(s) {
  return String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function scanSkills({ root = process.cwd(), env = process.env, extraRoots = [], hostScope = '' } = {}) {
  const activeHost = detectHostScope(env, hostScope);
  const candidateRoots = discoverSkillRoots({ root, env, extraRoots, hostScope: activeHost });
  const scannedRoots = [];
  const unscannedRoots = [];
  const byRealPath = new Map();
  const byName = new Map();

  for (const r of candidateRoots) {
    if (!fs.existsSync(r.path)) continue;
    let entries;
    try {
      entries = fs.readdirSync(r.path, { withFileTypes: true });
    } catch (err) {
      unscannedRoots.push({ path: r.path, sourceTier: r.sourceTier, error: err.code || err.message });
      continue;
    }
    scannedRoots.push(r);
    for (const entry of entries) {
      if (entry.name.startsWith('.')) continue;
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const dirPath = path.join(r.path, entry.name);
      if (!isDir(dirPath)) continue;
      const skillMd = path.join(dirPath, 'SKILL.md');
      if (!fs.existsSync(skillMd)) continue;

      const resolvedPath = safeRealpath(dirPath);
      const realKey = resolvedPath.toLowerCase();
      if (byRealPath.has(realKey)) {
        const existing = byRealPath.get(realKey);
        if (!existing.sources.includes(r.sourceTier)) existing.sources.push(r.sourceTier);
        continue;
      }

      let text;
      try {
        text = fs.readFileSync(skillMd, 'utf8');
      } catch {
        continue;
      }
      const fullCandidate = path.join(dirPath, 'SKILL_FULL.md');
      const fullMdPath = fs.existsSync(fullCandidate) ? fullCandidate : null;
      const bodyText = fullMdPath ? fs.readFileSync(fullMdPath, 'utf8') : text;
      const { data, body } = parseFrontmatter(text);
      const name = String(data.name || entry.name).trim();
      if (!name || name === 'skill-dispatcher') continue;
      const desc = String(data.description || '').replace(/\s+/g, ' ').replace(/\|/g, '/').trim();
      const { requiredEnvKeys, missingKeys } = extractRequiredKeys(bodyText || body, env);

      const item = {
        name,
        dirName: entry.name,
        sourceTier: r.sourceTier,
        sources: [r.sourceTier],
        availability: r.availability,
        priority: r.priority,
        skillMdPath: skillMd,
        fullMdPath,
        resolvedPath,
        category: classifyCategory(name, desc),
        triggers: extractTriggers(desc),
        description: desc.slice(0, 400),
        requiredEnvKeys,
        missingKeys,
      };
      byRealPath.set(realKey, item);

      const prev = byName.get(name);
      if (!prev || item.priority < prev.priority || (item.priority === prev.priority && item.description.length > prev.description.length)) {
        byName.set(name, item);
      }
    }
  }

  const skills = [...byName.values()].sort((a, b) => a.priority - b.priority || a.name.localeCompare(b.name));
  return {
    schema: SCHEMA,
    hostScope: activeHost || null,
    scannedAt: new Date().toISOString(),
    projectRoot: path.resolve(root),
    scannedRoots,
    unscannedRoots,
    count: skills.length,
    skills,
  };
}

function rootsFingerprint(roots) {
  const parts = [];
  for (const r of roots) {
    try {
      const st = fs.statSync(r.path);
      if (!st.isDirectory()) continue;
      const count = fs.readdirSync(r.path).length;
      parts.push(`${r.path}|${r.availability}|${count}|${Math.trunc(st.mtimeMs)}`);
    } catch {
      // missing or unreadable
    }
  }
  return parts.join('\n');
}

function renderCatalogMarkdown(catalog) {
  const lines = [
    '# Skill Capability Catalog',
    '',
    ...(catalog.hostScope ? [`- Host scope: ${catalog.hostScope}`] : []),
    `- Scanned at: ${catalog.scannedAt}`,
    `- Project root: ${catalog.projectRoot}`,
    `- Total skills: ${catalog.count}`,
    `- Scanned roots: ${catalog.scannedRoots.length}; Unscanned roots: ${catalog.unscannedRoots.length}`,
    '',
    '| Skill | Availability | Category | Source | Keys | Description |',
    '|---|---|---|---|---|---|',
  ];
  for (const s of catalog.skills) {
    const keys = s.requiredEnvKeys.length ? s.requiredEnvKeys.join(', ') : 'none';
    const desc = s.description.slice(0, 120).replace(/\|/g, '/');
    lines.push(`| ${s.name} | ${s.availability} | ${s.category} | ${s.sourceTier} | ${keys} | ${desc} |`);
  }
  return `${lines.join('\n')}\n`;
}

export function ensureCatalog({
  root = process.cwd(),
  env = process.env,
  extraRoots = [],
  hostScope = '',
  refresh = false,
  maxAgeHours = DEFAULT_MAX_AGE_HOURS,
} = {}) {
  const activeHost = detectHostScope(env, hostScope);
  const dir = stateDir(env);
  const { jsonFile, mdFile } = catalogPathsForHost(dir, activeHost);
  const candidateRoots = discoverSkillRoots({ root, env, extraRoots, hostScope: activeHost });
  const fp = `host:${activeHost || 'default'}\n${rootsFingerprint(candidateRoots)}`;

  if (!refresh && fs.existsSync(jsonFile)) {
    const cached = readJsonSafe(jsonFile, null);
    if (cached && cached.schema === SCHEMA && cached.fingerprint === fp && Array.isArray(cached.skills)) {
      const ageMs = Date.now() - Date.parse(cached.scannedAt || 0);
      if (Number.isFinite(ageMs) && ageMs <= maxAgeHours * 3600 * 1000) {
        return { ...cached, cacheHit: true, catalogFile: jsonFile, markdownFile: mdFile };
      }
    }
  }

  const fresh = scanSkills({ root, env, extraRoots, hostScope: activeHost });
  fresh.fingerprint = fp;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(jsonFile, `${JSON.stringify(fresh, null, 2)}\n`, 'utf8');
  fs.writeFileSync(mdFile, renderCatalogMarkdown(fresh), 'utf8');
  return { ...fresh, cacheHit: false, catalogFile: jsonFile, markdownFile: mdFile };
}

export function splitSubtasks(query) {
  const parts = String(query || '')
    .split(SPLIT_RE)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
  return parts.length > 1 ? parts : [String(query || '').trim()].filter(Boolean);
}

export function extractQueryTerms(text) {
  const cleaned = String(text || '').toLowerCase().replace(FILLER_RE, ' ');
  const words = new Set(cleaned.match(/[a-z0-9][a-z0-9-]{1,}/g) || []);
  for (const run of cleaned.match(/[\u4e00-\u9fff]{2,}/g) || []) {
    words.add(run);
    for (let i = 0; i < run.length - 1; i++) words.add(run.slice(i, i + 2));
  }
  return [...words].filter((w) => !GENERIC_TERMS.has(w));
}

function termHits(term, text) {
  const t = String(term || '').toLowerCase().trim();
  if (!t || GENERIC_TERMS.has(t)) return false;
  if (/^[a-z0-9 .\-]+$/.test(t)) {
    return t.length >= 2 && new RegExp(`(?<![a-z0-9])${escapeRe(t)}(?![a-z0-9])`).test(text);
  }
  return t.length >= 2 && text.includes(t);
}

export function loadOverrides(env = process.env) {
  const file = path.join(stateDir(env), OVERRIDES_FILE);
  const data = readJsonSafe(file, null);
  return { file, data };
}

export function scoreSubtask(subtask, catalog, overrides = null, top = 3) {
  const q = String(subtask || '').toLowerCase();
  const terms = extractQueryTerms(subtask);
  const ovEntries = overrides?.entries || {};
  const overlapRules = overrides?.overlapRules || [];

  const catScores = new Map();
  for (const [cat, words] of CATEGORIES) {
    let c = 0;
    for (const w of words) {
      if (termHits(w, q)) c += 1;
    }
    catScores.set(cat, c);
  }

  const preferredByOverlap = new Set();
  for (const rule of overlapRules) {
    const keywords = Array.isArray(rule.keywords) ? rule.keywords : [];
    if (keywords.some((k) => termHits(k, q))) {
      for (const s of rule.prefer || []) preferredByOverlap.add(s);
    }
  }

  const scored = [];
  for (const skill of catalog.skills || []) {
    const ov = ovEntries[skill.name] || {};
    const triggers = [...new Set([...(skill.triggers || []), ...(ov.keywords || [])])];
    const descAll = `${skill.description || ''} ${skill.name} ${ov.capability || ''}`.toLowerCase();

    // Check exclusion / handoff boundary
    if (ov.excludeIf && Array.isArray(ov.excludeIf) && ov.excludeIf.some((k) => termHits(k, q))) {
      continue;
    }

    let trigHits = 0;
    for (const t of triggers) {
      if (termHits(t, q)) trigHits += 1;
    }

    const nameTokens = new Set(skill.name.toLowerCase().split(/[-_\s]+/));
    let kwHits = 0;
    let nameHit = false;
    for (const w of terms) {
      if (nameTokens.has(w) || nameTokens.has(`${w}x`)) nameHit = true;
      if (termHits(w, descAll) || nameTokens.has(w) || nameTokens.has(`${w}x`)) kwHits += 1;
    }
    kwHits = Math.min(6, kwHits);

    const effectiveCategory = ov.category || skill.category;
    const catMatch = (catScores.get(effectiveCategory) || 0) > 0;
    const overlapBoost = preferredByOverlap.has(skill.name) ? 4 : 0;

    const content = (5 * trigHits) + kwHits + (nameHit ? 2 : 0) + (catMatch && (trigHits > 0 || kwHits > 0) ? 3 : 0) + overlapBoost;
    if (content <= 0) continue;

    const onTopic = trigHits >= 1 || nameHit || (catMatch && kwHits >= 1) || overlapBoost > 0;
    let score = content;
    if (onTopic && ov.frequent) score += 3;
    if (skill.availability === 'active') score += 1;
    const missingKeys = skill.missingKeys || [];
    if (missingKeys.length > 0) score -= 2;

    scored.push({
      name: skill.name,
      score,
      onTopic,
      availability: skill.availability,
      sourceTier: skill.sourceTier,
      category: effectiveCategory,
      frequent: Boolean(ov.frequent),
      targetBot: ov.targetBot || null,
      skillMdPath: skill.skillMdPath,
      fullMdPath: skill.fullMdPath,
      missingKeys,
      fallbackNote: missingKeys.length ? `missing env keys: ${missingKeys.join(', ')}` : null,
    });
  }

  scored.sort((a, b) => {
    if (a.onTopic !== b.onTopic) return a.onTopic ? -1 : 1;
    if (a.score !== b.score) return b.score - a.score;
    const rankAvail = (v) => (v === 'active' ? 0 : v === 'host-available' ? 1 : 2);
    return rankAvail(a.availability) - rankAvail(b.availability) || a.name.localeCompare(b.name);
  });

  return scored.slice(0, top);
}

export function routeQuery({ query, subtasks = null, catalog, overrides = null, top = 3 }) {
  const parts = Array.isArray(subtasks) && subtasks.length ? subtasks : splitSubtasks(query);
  return {
    query: query || parts.join(' | '),
    catalogCount: catalog.count,
    subtasks: parts.map((part, idx) => {
      const candidates = scoreSubtask(part, catalog, overrides, top);
      return {
        index: idx + 1,
        subtask: part,
        primary: candidates[0] || null,
        fallback: candidates[1] || null,
        candidates,
        noMatch: candidates.length === 0 || !candidates[0].onTopic,
      };
    }),
  };
}

export function parseRoutingTableMarkdown(text) {
  const entries = {};
  const overlapRules = [];
  for (const rawLine of String(text || '').replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim();
    if (!line.startsWith('|')) continue;
    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (cells.length < 6) continue;
    // Detect S01..S100d style manual routing table: | ID | Skill | Category | Keywords | Capability | Restrictions | TargetBot | Keys | Market | Frequent |
    if (!/^S\d+/i.test(cells[0])) continue;
    const skillName = cells[1].replace(/\s*\([^)]*\)/g, '').trim();
    if (!skillName) continue;
    const kwText = cells[3] || '';
    const keywords = kwText
      .split(/[\u3001\uff0c,;\uff1b/]+/)
      .map((k) => k.trim())
      .filter((k) => k.length >= 2 && k.length <= 40);
    const frequentCell = cells[cells.length - 1] || '';
    const targetBot = cells[6] && !/^(\u5f85\u8865|tbd|-)$/i.test(cells[6]) ? cells[6] : null;
    entries[skillName] = {
      id: cells[0],
      rawCategory: cells[2] || '',
      keywords,
      capability: cells[4] || '',
      restrictions: cells[5] || '',
      targetBot,
      frequent: frequentCell === '\u662f' || /^yes|true$/i.test(frequentCell),
    };
  }
  return {
    schema: 1,
    importedAt: new Date().toISOString(),
    entries,
    overlapRules,
  };
}

export function parseArgs(argv) {
  const [command, ...rest] = argv;
  if (!command || command === '--help' || command === '-h') return { help: true };
  const commands = ['ensure', 'scan', 'status', 'list', 'route', 'import-rules', 'config-roots'];
  if (!commands.includes(command)) throw new UsageError(`unknown command: ${command}`);
  const opts = { command, root: process.cwd(), extraRoots: [], json: false, refresh: false, top: 3, maxAgeHours: DEFAULT_MAX_AGE_HOURS };
  const valued = {
    '--host': 'host', '--root': 'root', '--query': 'query', '--task': 'query', '--subtasks': 'subtasks', '--top': 'top',
    '--max-age-hours': 'maxAgeHours', '--category': 'category', '--availability': 'availability',
    '--from': 'from', '--out': 'out', '--add': 'add', '--remove': 'remove',
  };
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--help' || a === '-h') return { help: true };
    if (a === '--json') { opts.json = true; continue; }
    if (a === '--refresh') { opts.refresh = true; continue; }
    if (a === '--show') { opts.show = true; continue; }
    if (a === '--extra-root') {
      const v = rest[++i];
      if (!v) throw new UsageError('--extra-root needs a directory');
      opts.extraRoots.push(v);
      continue;
    }
    if (valued[a]) {
      const v = rest[++i];
      if (v === undefined) throw new UsageError(`${a} needs a value`);
      opts[valued[a]] = v;
      continue;
    }
    throw new UsageError(`unknown argument: ${a}`);
  }
  if (command === 'route' && !opts.query && !opts.subtasks) {
    throw new UsageError('route needs --query or --subtasks');
  }
  if (command === 'import-rules' && !opts.from) {
    throw new UsageError('import-rules needs --from <routing-index.md>');
  }
  if (command === 'config-roots' && !opts.show && !opts.add && !opts.remove) {
    opts.show = true;
  }
  opts.top = Number(opts.top) || 3;
  opts.maxAgeHours = Number(opts.maxAgeHours) || DEFAULT_MAX_AGE_HOURS;
  return opts;
}

export function main(argv = process.argv.slice(2), env = process.env) {
  let opts;
  try {
    opts = parseArgs(argv);
  } catch (err) {
    if (err instanceof UsageError) {
      process.stderr.write(`skill-catalog: ${err.message}\nRun with --help for usage.\n`);
      return 1;
    }
    throw err;
  }
  if (opts.help) {
    process.stdout.write(USAGE);
    return 0;
  }

  if (opts.command === 'config-roots') {
    const cfg = readConfig(env);
    let next = [...cfg.extraRoots];
    if (opts.add) {
      const abs = path.resolve(opts.add);
      if (!next.includes(abs)) next.push(abs);
    }
    if (opts.remove) {
      const abs = path.resolve(opts.remove);
      next = next.filter((x) => path.resolve(x) !== abs && x !== opts.remove);
    }
    if (opts.add || opts.remove) {
      fs.mkdirSync(path.dirname(cfg.file), { recursive: true });
      fs.writeFileSync(cfg.file, `${JSON.stringify({ extraRoots: next }, null, 2)}\n`, 'utf8');
    }
    process.stdout.write(`${JSON.stringify({ ok: true, configFile: cfg.file, extraRoots: next }, null, 2)}\n`);
    return 0;
  }

  if (opts.command === 'import-rules') {
    const src = path.resolve(opts.from);
    if (!fs.existsSync(src)) {
      process.stderr.write(`skill-catalog: file not found: ${src}\n`);
      return 2;
    }
    const parsed = parseRoutingTableMarkdown(fs.readFileSync(src, 'utf8'));
    const outFile = opts.out ? path.resolve(opts.out) : path.join(stateDir(env), OVERRIDES_FILE);
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, `${JSON.stringify(parsed, null, 2)}\n`, 'utf8');
    process.stdout.write(`${JSON.stringify({ ok: true, entriesImported: Object.keys(parsed.entries).length, outFile }, null, 2)}\n`);
    return 0;
  }

  if (opts.command === 'status') {
    const dir = stateDir(env);
    const activeHost = detectHostScope(env, opts.host || '');
    const { jsonFile } = catalogPathsForHost(dir, activeHost);
    const cached = readJsonSafe(jsonFile, null);
    const overrides = loadOverrides(env);
    const roots = discoverSkillRoots({ root: opts.root, env, extraRoots: opts.extraRoots, hostScope: activeHost });
    const out = {
      ok: true,
      hostScope: activeHost || null,
      catalogExists: Boolean(cached),
      catalogFile: jsonFile,
      scannedAt: cached?.scannedAt || null,
      count: cached?.count || 0,
      unscannedRoots: cached?.unscannedRoots || [],
      discoveredRoots: roots.filter((r) => isDir(r.path)).map((r) => ({ path: r.path, sourceTier: r.sourceTier, availability: r.availability })),
      overridesExists: Boolean(overrides.data),
      overridesFile: overrides.file,
    };
    process.stdout.write(`${JSON.stringify(out, null, 2)}\n`);
    return 0;
  }

  if (opts.command === 'scan' || opts.command === 'ensure') {
    const catalog = ensureCatalog({
      root: opts.root,
      env,
      extraRoots: opts.extraRoots,
      hostScope: opts.host || '',
      refresh: opts.command === 'scan' || opts.refresh,
      maxAgeHours: opts.maxAgeHours,
    });
    if (opts.json || opts.command === 'ensure' || opts.command === 'scan') {
      const summary = {
        ok: true,
        hostScope: catalog.hostScope,
        cacheHit: catalog.cacheHit,
        scannedAt: catalog.scannedAt,
        count: catalog.count,
        catalogFile: catalog.catalogFile,
        markdownFile: catalog.markdownFile,
        scannedRoots: catalog.scannedRoots,
        unscannedRoots: catalog.unscannedRoots,
      };
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    }
    return 0;
  }

  if (opts.command === 'list') {
    const catalog = ensureCatalog({ root: opts.root, env, extraRoots: opts.extraRoots, hostScope: opts.host || '' });
    let list = catalog.skills;
    if (opts.category) list = list.filter((s) => s.category === opts.category);
    if (opts.availability && opts.availability !== 'all') list = list.filter((s) => s.availability === opts.availability);
    process.stdout.write(`${JSON.stringify({ ok: true, count: list.length, skills: list }, null, 2)}\n`);
    return 0;
  }

  if (opts.command === 'route') {
    const catalog = ensureCatalog({ root: opts.root, env, extraRoots: opts.extraRoots, hostScope: opts.host || '', refresh: opts.refresh });
    const overrides = loadOverrides(env).data;
    const subtasks = opts.subtasks ? opts.subtasks.split('|').map((s) => s.trim()).filter(Boolean) : null;
    const routed = routeQuery({ query: opts.query, subtasks, catalog, overrides, top: opts.top });
    process.stdout.write(`${JSON.stringify({ ok: true, ...routed }, null, 2)}\n`);
    return 0;
  }

  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  process.exitCode = main();
}
