#!/usr/bin/env node
// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Static checks for the plugin source tree. Usage: node scripts/check-bundle.mjs [root]

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { verifyTarget } from '../targets/index.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SEMVER = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const HOOK_EVENTS = new Set(['SessionStart', 'PreToolUse', 'PostToolUse', 'PreInvocation', 'PostInvocation', 'Stop']);
const LICENSE_HEAD = 'GNU AFFERO GENERAL PUBLIC LICENSE';
const SPDX_EXPR = 'AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial';
const SKILL_LICENSE = 'AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial (see LICENSE and COMMERCIAL-LICENSE.md)';
const UNSAFE_DOM = /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b|\beval\s*\(/;
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist']);
const TEXT_EXT = new Set(['.md', '.mjs', '.cjs', '.js', '.json', '.html', '.svg', '.txt', '.yml', '.yaml']);

export function parseFrontmatter(text) {
  const norm = text.replace(/\r\n/g, '\n');
  if (!norm.startsWith('---\n')) return null;
  const end = norm.indexOf('\n---', 4);
  if (end === -1) return null;
  const data = {};
  const problems = [];
  for (const line of norm.slice(4, end).split('\n')) {
    if (!line.trim() || /^\s/.test(line)) continue;
    const m = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(line);
    if (!m) {
      problems.push(`unparsable frontmatter line: ${line}`);
      continue;
    }
    if (/^[>|][+-]?$/.test(m[2].trim())) problems.push(`"${m[1]}" must be a single-line value`);
    data[m[1]] = m[2].trim();
  }
  return { data, problems, body: norm.slice(end + 4) };
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (SKIP_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else out.push(full);
  }
  return out;
}

const rel = (root, p) => path.relative(root, p).split(path.sep).join('/');

function readJson(file, errors, label) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    errors.push(`${label}: ${e.message}`);
    return null;
  }
}

function checkManifests(root, errors) {
  const plugin = readJson(path.join(root, 'plugin.json'), errors, 'plugin.json');
  if (!plugin) return;
  if (plugin.name !== 'orchestra-kit') errors.push('plugin.json: name must be "orchestra-kit"');
  if (!SEMVER.test(plugin.version || '')) errors.push('plugin.json: version must be semver');
  if (!plugin.description || plugin.description.length < 20) errors.push('plugin.json: description missing or too short');
  if (!plugin.author?.name) errors.push('plugin.json: author.name missing');
  if (plugin.logo && !fs.existsSync(path.join(root, plugin.logo))) errors.push(`plugin.json: logo not found: ${plugin.logo}`);
  const pkg = readJson(path.join(root, 'package.json'), errors, 'package.json');
  if (pkg && pkg.version !== plugin.version) errors.push(`package.json version ${pkg.version} differs from plugin.json ${plugin.version}`);
  const sc = readJson(path.join(root, 'sidecars', 'dispatch-monitor', 'sidecar.json'), errors, 'sidecar.json');
  if (sc) {
    if (sc.has_web_ui !== true) errors.push('sidecar.json: has_web_ui must be true');
    const view = sc.ui_config?.views?.find((v) => v.entrypoint === 'SIDECAR_UI_ENTRYPOINT_AUX_PANE');
    if (!view) errors.push('sidecar.json: needs an AUX_PANE view');
    if (sc.command !== 'node') errors.push('sidecar.json: command must be node');
    for (const a of sc.args || []) {
      if (!fs.existsSync(path.join(root, 'sidecars', 'dispatch-monitor', a))) errors.push(`sidecar.json: arg not found: ${a}`);
    }
    if (sc.env?.ORCHESTRA_KIT_PANEL_VERSION && sc.env.ORCHESTRA_KIT_PANEL_VERSION !== plugin.version) {
      errors.push('sidecar.json: ORCHESTRA_KIT_PANEL_VERSION differs from plugin version');
    }
  }
}

function checkHooks(root, errors) {
  const file = path.join(root, 'hooks.json');
  if (!fs.existsSync(file)) return errors.push('hooks.json missing at plugin root');
  const hooks = readJson(file, errors, 'hooks.json');
  if (!hooks) return undefined;
  for (const [name, spec] of Object.entries(hooks)) {
    for (const [event, handlers] of Object.entries(spec)) {
      if (event === 'enabled') continue;
      if (!HOOK_EVENTS.has(event)) {
        errors.push(`hooks.json ${name}: unknown event ${event}`);
        continue;
      }
      const flat = (Array.isArray(handlers) ? handlers : []).flatMap((h) => (h.hooks ? h.hooks : [h]));
      for (const h of flat) {
        const m = /node\s+(\.\/\S+)/.exec(h.command || '');
        if (!m) errors.push(`hooks.json ${name}/${event}: command must be "node ./<script>"`);
        else if (!fs.existsSync(path.join(root, m[1]))) errors.push(`hooks.json ${name}/${event}: script not found ${m[1]}`);
        if (h.timeout != null && !(h.timeout > 0 && h.timeout <= 30)) errors.push(`hooks.json ${name}/${event}: timeout out of range`);
      }
    }
  }
  return undefined;
}

function checkSkills(root, errors, rootLicense) {
  const dir = path.join(root, 'skills');
  const names = fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name) : [];
  if (!names.length) errors.push('no skills found');
  for (const name of names) {
    const sdir = path.join(dir, name);
    const file = path.join(sdir, 'SKILL.md');
    if (!fs.existsSync(file)) {
      errors.push(`skills/${name}: SKILL.md missing`);
      continue;
    }
    const fm = parseFrontmatter(fs.readFileSync(file, 'utf8'));
    if (!fm) {
      errors.push(`skills/${name}/SKILL.md: frontmatter missing`);
      continue;
    }
    errors.push(...fm.problems.map((p) => `skills/${name}/SKILL.md: ${p}`));
    if (fm.data.name !== name) errors.push(`skills/${name}/SKILL.md: name "${fm.data.name}" must equal directory`);
    if (!fm.data.description || fm.data.description.length > 1024) errors.push(`skills/${name}/SKILL.md: description missing or over 1024 chars`);
    if (fm.data.license !== SKILL_LICENSE) errors.push(`skills/${name}/SKILL.md: license line must be "${SKILL_LICENSE}"`);
    for (const m of fm.body.matchAll(/\]\(((?:references|scripts)\/[^)#\s]+)\)/g)) {
      if (!fs.existsSync(path.join(sdir, m[1]))) errors.push(`skills/${name}/SKILL.md: broken link ${m[1]}`);
    }
    const lic = path.join(sdir, 'LICENSE');
    if (!fs.existsSync(lic) || fs.readFileSync(lic, 'utf8') !== rootLicense) errors.push(`skills/${name}/LICENSE must match the root LICENSE (run the build to sync)`);
  }
}

function checkAgents(root, errors) {
  const dir = path.join(root, 'agents');
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!f.endsWith('.md')) continue;
    const fm = parseFrontmatter(fs.readFileSync(path.join(dir, f), 'utf8'));
    if (!fm) {
      errors.push(`agents/${f}: frontmatter missing`);
      continue;
    }
    errors.push(...fm.problems.map((p) => `agents/${f}: ${p}`));
    if (fm.data.name !== f.slice(0, -3)) errors.push(`agents/${f}: name must equal file name`);
    if (!fm.data.description) errors.push(`agents/${f}: description missing`);
    if (fm.data.subagent !== 'true') errors.push(`agents/${f}: subagent must be true`);
  }
}

function checkLicense(root, errors) {
  const file = path.join(root, 'LICENSE');
  if (!fs.existsSync(file)) {
    errors.push('LICENSE missing');
    return '';
  }
  const text = fs.readFileSync(file, 'utf8');
  if (!text.startsWith(LICENSE_HEAD)) errors.push(`LICENSE must start with "${LICENSE_HEAD}"`);
  const flat = text.replace(/\s+/g, ' ');
  for (const needle of [
    'Version 3, 19 November 2007',
    'Additional Terms under Section 7(b)',
    'Licensor: vincent',
    'Copyright (c) 2026 vincent',
    'COMMERCIAL-LICENSE.md',
  ]) {
    if (!flat.includes(needle)) errors.push(`LICENSE missing: ${needle}`);
  }
  if (/Justin Chen|interjc/i.test(text)) errors.push('LICENSE must not name earlier authors');
  if (!fs.existsSync(path.join(root, 'NOTICE'))) errors.push('NOTICE missing');
  if (!fs.existsSync(path.join(root, 'COMMERCIAL-LICENSE.md'))) errors.push('COMMERCIAL-LICENSE.md missing');
  if (fs.existsSync(path.join(root, 'plugin.json')) && !fs.existsSync(path.join(root, 'CONTRIBUTING.md'))) {
    errors.push('CONTRIBUTING.md missing');
  }
  return text;
}

function checkContent(root, errors) {
  const personal = [/[A-Za-z]:\\+Users\\+(?!<|\.\.\.|%|\{|\$|name|user|you)[A-Za-z0-9._-]+\\+/i, /\/home\/(?!<|\.\.\.|user|name|you)[a-z0-9._-]+\//i, /\/Users\/(?!<|\.\.\.|user|name|you)[A-Za-z0-9._-]+\//];
  const secrets = [/AIza[0-9A-Za-z_-]{30,}/, /\bsk-[A-Za-z0-9]{20,}/, /\bgh[pousr]_[A-Za-z0-9]{30,}/, /-----BEGIN [A-Z ]*PRIVATE KEY-----/];
  for (const file of walk(root)) {
    if (!TEXT_EXT.has(path.extname(file).toLowerCase())) continue;
    const r = rel(root, file);
    if (r.startsWith('tests/fixtures/')) continue;
    const text = fs.readFileSync(file, 'utf8');
    for (const re of personal) if (re.test(text)) errors.push(`${r}: contains a personal filesystem path`);
    for (const re of secrets) if (re.test(text)) errors.push(`${r}: contains a secret-like literal`);
    if (r.startsWith('lib/dispatch-hub/panel.html')) {
      if (UNSAFE_DOM.test(text)) errors.push(`${r}: unsafe DOM API (use textContent / createElement)`);
      if (!text.includes('Orchestra Kit (Universal Edition)') || !text.includes('vincent') || !text.includes('AGPL-3.0')) {
        errors.push(`${r}: missing required Section 7(b) UI attribution footer`);
      }
    }
    if (
      /^(?:lib|scripts|targets|sidecars)\/.+\.mjs$/.test(r)
      && (!text.includes(`SPDX-License-Identifier: ${SPDX_EXPR}`) || !text.includes('Copyright (c) 2026 vincent'))
    ) {
      errors.push(`${r}: missing SPDX/copyright header`);
    }
    if (/^(skills|agents)\//.test(r) && /Justin Chen|interjc|subagent-team-skills|subagent[-_ ]team/i.test(text)) errors.push(`${r}: references earlier project`);
  }
}

function maskStringsAndCommentsPreserveLines(src) {
  let code = '';
  let noComments = '';
  let i = 0;
  let quote = '';
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote) {
      noComments += ch;
      code += ch === '\n' ? '\n' : ' ';
      if (ch === '\\' && i + 1 < src.length) {
        noComments += next;
        code += next === '\n' ? '\n' : ' ';
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      noComments += ch;
      code += ' ';
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') {
        code += ' ';
        noComments += ' ';
        i += 1;
      }
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      code += '  ';
      noComments += '  ';
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') {
          code += '\n';
          noComments += '\n';
        } else {
          code += ' ';
          noComments += ' ';
        }
        i += 1;
      }
      code += '  ';
      noComments += '  ';
      i += 2;
      continue;
    }
    code += ch;
    noComments += ch;
    i += 1;
  }
  return { code, noComments };
}

function extractCallBlock(src, openParenIdx) {
  let depth = 1;
  let i = openParenIdx + 1;
  let quote = '';
  while (i < src.length && depth > 0) {
    const ch = src[i];
    const next = src[i + 1];
    if (quote) {
      if (ch === '\\' && i + 1 < src.length) {
        i += 2;
        continue;
      }
      if (ch === quote) quote = '';
      i += 1;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === '(') depth += 1;
    else if (ch === ')') depth -= 1;
    else if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i += 1;
      continue;
    }
    i += 1;
  }
  return src.slice(openParenIdx, i);
}

const CHILD_PROCESS_IMPORT_RE = /(?:from\s+['"](?:node:)?child_process['"]|require\(\s*['"](?:node:)?child_process['"]\s*\))/;
const SUBPROCESS_CALL_RE = /(?<![.\w$])(spawn|spawnSync|execFile|execFileSync|exec|execSync)\s*\(/g;
const FORBIDDEN_CONSOLE_RE = /\b(?:wt\.exe|conhost\.exe)\b|['"]\/k['"]/i;

export function checkSilentSubprocesses(root = path.resolve(HERE, '..'), errors = []) {
  for (const file of walk(root)) {
    if (!/\.(?:mjs|js|cjs)$/i.test(file)) continue;
    const r = rel(root, file);
    if (r.startsWith('tests/fixtures/')) continue;
    const raw = fs.readFileSync(file, 'utf8');
    if (!CHILD_PROCESS_IMPORT_RE.test(raw)) continue;
    const { code, noComments } = maskStringsAndCommentsPreserveLines(raw);
    SUBPROCESS_CALL_RE.lastIndex = 0;
    let match;
    while ((match = SUBPROCESS_CALL_RE.exec(code)) !== null) {
      const fnName = match[1];
      const before = code.slice(Math.max(0, match.index - 24), match.index);
      if (/(?:\bfunction|\bimport|\bexport)\s+$/.test(before)) continue;
      const openIdx = noComments.indexOf('(', match.index);
      if (openIdx === -1) continue;
      const callBlock = extractCallBlock(noComments, openIdx);
      const line = code.slice(0, match.index).split('\n').length;
      if (!/\bwindowsHide\s*:\s*true\b/.test(callBlock)) {
        errors.push(`${r}:${line}: ${fnName}() must specify windowsHide: true (silent background execution policy)`);
      }
      if (/\bshell\s*:\s*true\b/.test(callBlock)) {
        errors.push(`${r}:${line}: ${fnName}() must not use shell: true (prevents Windows console popups)`);
      }
      if (FORBIDDEN_CONSOLE_RE.test(callBlock)) {
        errors.push(`${r}:${line}: ${fnName}() uses forbidden interactive console launcher`);
      }
    }
  }
  return errors;
}

export function runChecks(root = path.resolve(HERE, '..')) {
  const errors = [];
  checkManifests(root, errors);
  checkHooks(root, errors);
  const license = checkLicense(root, errors);
  checkSkills(root, errors, license);
  checkAgents(root, errors);
  checkContent(root, errors);
  checkSilentSubprocesses(root, errors);
  return errors;
}

export function verifyTargetBundle(target, outDir) {
  const errors = [...verifyTarget(target, outDir)];
  if (fs.existsSync(outDir)) checkContent(outDir, errors);
  return errors;
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const errors = runChecks(process.argv[2] ? path.resolve(process.argv[2]) : undefined);
  if (errors.length) {
    for (const e of errors) console.error(`x ${e}`);
    process.exitCode = 1;
  } else {
    console.log('ok: all checks passed');
  }
}
