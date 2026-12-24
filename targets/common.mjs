// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Shared clean-room target compilation helpers for Antigravity, Codex, Zcode, and DeepSeekHarness.

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_RUNTIME_SCRIPTS = [
  'board.mjs',
  'run-external.mjs',
  'hook-telemetry.mjs',
  'hook-bridge.mjs',
  'panel.mjs',
];

export const FORBIDDEN_BUNDLE_ITEMS = ['tests', 'docs', '.git', 'node_modules', 'package.json', 'dist'];

export const REQUIRED_AGENT_NAMES = [
  'team-reviewer',
  'team-reviewer-deep',
  'team-liaison',
  'team-skill-router',
];

export const REQUIRED_SKILL_FILES = [
  'skills/orchestra-kit/SKILL.md',
  'skills/skill-dispatcher/SKILL.md',
  'skills/team-memory/SKILL.md',
  'skills/external-delegation/SKILL.md',
  'skills/team-handover/SKILL.md',
];

export const REQUIRED_LIB_FILES = [
  'lib/dispatch-hub/server.mjs',
  'lib/dispatch-hub/panel.html',
  'lib/dispatch-hub/icons.mjs',
  'lib/dispatch-hub/store.mjs',
  'lib/mcp/server.mjs',
  'lib/adapters/hook-bridge.mjs',
  'lib/adapters/transcripts/dsh.mjs',
];

const DEFAULT_SKIP_NAMES = new Set(['.git', 'node_modules', 'tests', 'docs', 'dist']);

export function prepareOutDir(out) {
  fs.rmSync(out, { recursive: true, force: true });
  fs.mkdirSync(out, { recursive: true });
}

export function writeText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const normalized = String(text).replace(/\r\n/g, '\n');
  fs.writeFileSync(filePath, normalized, 'utf8');
}

export function writeJson(filePath, data) {
  writeText(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

export function readRootManifest(root) {
  const file = path.join(root, 'plugin.json');
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

export function syncLicenses(root) {
  const license = fs.readFileSync(path.join(root, 'LICENSE'), 'utf8');
  const skillsDir = path.join(root, 'skills');
  if (!fs.existsSync(skillsDir)) return;
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      fs.writeFileSync(path.join(skillsDir, entry.name, 'LICENSE'), license, 'utf8');
    }
  }
}

export function copyTree(src, dst, opts = {}) {
  const skipNames = opts.skipNames instanceof Set ? opts.skipNames : DEFAULT_SKIP_NAMES;
  fs.mkdirSync(dst, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) {
      copyTree(s, d, { skipNames });
    } else {
      fs.copyFileSync(s, d);
    }
  }
}

export function copyRuntimeFiles(root, out, opts = {}) {
  fs.mkdirSync(out, { recursive: true });
  for (const file of ['LICENSE', 'COMMERCIAL-LICENSE.md', 'NOTICE', 'README.md']) {
    const src = path.join(root, file);
    if (fs.existsSync(src)) {
      fs.copyFileSync(src, path.join(out, file));
    }
  }

  for (const dir of ['assets', 'skills', 'lib']) {
    const src = path.join(root, dir);
    if (fs.existsSync(src)) {
      copyTree(src, path.join(out, dir));
    }
  }

  const scripts = Array.isArray(opts.scripts) ? opts.scripts : DEFAULT_RUNTIME_SCRIPTS;
  if (scripts.length > 0) {
    const outScripts = path.join(out, 'scripts');
    fs.mkdirSync(outScripts, { recursive: true });
    for (const name of scripts) {
      const src = path.join(root, 'scripts', name);
      if (!fs.existsSync(src)) {
        throw new Error(`missing runtime script: scripts/${name}`);
      }
      fs.copyFileSync(src, path.join(outScripts, name));
    }
  }
}

function toolsLinesForTarget(agentName, target) {
  const isLiaison = agentName === 'team-liaison';
  switch (target) {
    case 'antigravity':
      return [
        'subagent: true',
        'mainAgent: false',
        isLiaison
          ? 'tools: [read_file, run_command, manage_task, send_message]'
          : 'tools: [read_file, run_command, manage_task]',
      ].join('\n');
    case 'zcode':
      return [
        'subagent: true',
        'mainAgent: false',
        'tools: [Read, Grep, Glob, Bash]',
        ...(isLiaison ? [] : ['readonly: true', 'disallowedTools: [Edit, Write, MultiEdit]']),
      ].join('\n');
    case 'codex':
    case 'dsh':
      return [
        'subagent: true',
        'mainAgent: false',
        isLiaison
          ? 'tools: [read_file, run_command, send_message]'
          : 'tools: [read_file, run_command]',
        ...(isLiaison ? [] : ['readonly: true']),
      ].join('\n');
    default:
      throw new Error(`unsupported agent compilation target: ${target}`);
  }
}

export function compileAgents(root, target, outAgentsDir) {
  const tmplDir = path.join(root, 'templates', 'agents');
  if (!fs.existsSync(tmplDir)) {
    throw new Error(`missing agent templates directory: ${tmplDir}`);
  }
  fs.mkdirSync(outAgentsDir, { recursive: true });

  const compiled = [];
  for (const entry of fs.readdirSync(tmplDir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.tmpl.md')) continue;
    const agentName = entry.name.slice(0, -'.tmpl.md'.length);
    const raw = fs.readFileSync(path.join(tmplDir, entry.name), 'utf8').replace(/\r\n/g, '\n');
    const toolsBlock = toolsLinesForTarget(agentName, target);
    let rendered = raw.replace('{{TOOLS_LINE}}', toolsBlock);
    if (rendered.includes('{{FRONTMATTER}}')) {
      rendered = rendered.replace('{{FRONTMATTER}}', `---\nname: ${agentName}\n${toolsBlock}\n---`);
    }
    if (!rendered.endsWith('\n')) rendered += '\n';
    const outPath = path.join(outAgentsDir, `${agentName}.md`);
    fs.writeFileSync(outPath, rendered, 'utf8');
    compiled.push(agentName);
  }
  return compiled;
}

export function buildMcpConfig(host, { pluginRootPrefix = '.', cwd = '' } = {}) {
  const prefix = pluginRootPrefix.replace(/\/+$/, '');
  const entry = {
    command: 'node',
    args: [`${prefix}/lib/mcp/server.mjs`, '--host', host, '--auto-panel'],
    env: {
      ORCHESTRA_KIT_HOST_SCOPE: host,
    },
  };
  if (cwd) entry.cwd = cwd;
  return {
    mcpServers: {
      'orchestra-kit': entry,
    },
  };
}

export function buildHookBridgeConfig(host, { pluginRootPrefix = '.' } = {}) {
  const prefix = pluginRootPrefix.replace(/\/+$/, '');
  const scriptRef = prefix === '.' ? './scripts/hook-bridge.mjs' : `"${prefix}/scripts/hook-bridge.mjs"`;
  const hook = (event, timeout, extra = '') => [
    {
      matcher: '*',
      hooks: [
        {
          type: 'command',
          command: `node ${scriptRef} --host ${host} --event ${event}${extra ? ` ${extra}` : ''}`,
          timeout,
        },
      ],
    },
  ];

  return {
    hooks: {
      SessionStart: hook('session-start', 10, '--ensure-panel'),
      PostToolUse: hook('post-tool', 5),
      Stop: hook('stop', 10),
    },
  };
}

export function verifyBundleLayout(out, requiredFiles, forbiddenItems = FORBIDDEN_BUNDLE_ITEMS) {
  const errors = [];
  for (const rel of requiredFiles) {
    if (!fs.existsSync(path.join(out, rel))) {
      errors.push(`missing in bundle: ${rel}`);
    }
  }
  for (const bad of forbiddenItems) {
    if (fs.existsSync(path.join(out, bad))) {
      errors.push(`dev item leaked into bundle: ${bad}`);
    }
  }
  return errors;
}
