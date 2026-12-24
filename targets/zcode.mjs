// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Zcode target builder & verifier.

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_SCRIPTS,
  FORBIDDEN_BUNDLE_ITEMS,
  REQUIRED_AGENT_NAMES,
  REQUIRED_LIB_FILES,
  REQUIRED_SKILL_FILES,
  buildHookBridgeConfig,
  buildMcpConfig,
  compileAgents,
  copyRuntimeFiles,
  prepareOutDir,
  readRootManifest,
  syncLicenses,
  verifyBundleLayout,
  writeJson,
} from './common.mjs';

const LICENSE_SPDX = 'AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial';

const REQUIRED_FILES = [
  '.zcode-plugin/plugin.json',
  '.mcp.json',
  'hooks/hooks.json',
  'LICENSE',
  'COMMERCIAL-LICENSE.md',
  'NOTICE',
  'README.md',
  'assets/logo.svg',
  ...REQUIRED_AGENT_NAMES.map((n) => `agents/${n}.md`),
  ...REQUIRED_SKILL_FILES,
  ...REQUIRED_LIB_FILES,
  ...DEFAULT_RUNTIME_SCRIPTS.map((s) => `scripts/${s}`),
];

export function buildZcode({ root, out }) {
  syncLicenses(root);
  prepareOutDir(out);

  const rootManifest = readRootManifest(root);
  const mcp = buildMcpConfig('zcode', {
    pluginRootPrefix: '${CLAUDE_PLUGIN_ROOT}',
    cwd: '${CLAUDE_PROJECT_DIR}',
  });
  const zcodePlugin = {
    name: 'orchestra-kit',
    version: rootManifest.version,
    description: rootManifest.description,
    author: {
      name: rootManifest.author?.name || 'vincent',
    },
    license: LICENSE_SPDX,
    skills: 'skills',
    hooks: './hooks/hooks.json',
    mcpServers: mcp.mcpServers,
  };

  writeJson(path.join(out, '.zcode-plugin', 'plugin.json'), zcodePlugin);
  writeJson(path.join(out, '.mcp.json'), mcp);
  writeJson(path.join(out, 'hooks', 'hooks.json'), buildHookBridgeConfig('zcode', { pluginRootPrefix: '${CLAUDE_PLUGIN_ROOT}' }));

  compileAgents(root, 'zcode', path.join(out, 'agents'));
  copyRuntimeFiles(root, out, { scripts: DEFAULT_RUNTIME_SCRIPTS });

  return { target: 'zcode', out };
}

export function verifyZcode(out) {
  const errors = verifyBundleLayout(out, REQUIRED_FILES, FORBIDDEN_BUNDLE_ITEMS);
  const pluginPath = path.join(out, '.zcode-plugin', 'plugin.json');
  if (fs.existsSync(pluginPath)) {
    try {
      const manifest = JSON.parse(fs.readFileSync(pluginPath, 'utf8'));
      const scope = manifest?.mcpServers?.['orchestra-kit']?.env?.ORCHESTRA_KIT_HOST_SCOPE;
      if (scope !== 'zcode') {
        errors.push('.zcode-plugin/plugin.json: ORCHESTRA_KIT_HOST_SCOPE must be "zcode"');
      }
    } catch (err) {
      errors.push(`.zcode-plugin/plugin.json invalid JSON: ${err.message}`);
    }
  }
  return errors;
}
