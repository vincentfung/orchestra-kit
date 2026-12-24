// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Codex target builder & verifier (Codex CLI + 0.174 cache compatibility).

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
  writeText,
} from './common.mjs';

const LICENSE_SPDX = 'AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial';

const REQUIRED_FILES = [
  'plugin.json',
  '.codex-plugin/plugin.json',
  '.claude-plugin/plugin.json',
  '.mcp.json',
  'hooks/hooks.json',
  'AGENTS.snippet.md',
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

function buildCodexManifest(rootManifest) {
  return {
    name: 'orchestra-kit',
    displayName: rootManifest.displayName || 'Orchestra Kit (Universal Edition)',
    version: rootManifest.version,
    description: rootManifest.description,
    author: {
      name: rootManifest.author?.name || 'vincent',
    },
    license: LICENSE_SPDX,
    logo: rootManifest.logo || 'assets/logo.svg',
    skills: './skills',
    hooks: './hooks/hooks.json',
    mcpServers: './.mcp.json',
  };
}

function buildAgentsSnippet() {
  return `# Orchestra Kit (Codex Host)

Orchestra Kit runs in strict \`codex\` host scope (\`ORCHESTRA_KIT_HOST_SCOPE=codex\`).

## MCP Tools (via \`.mcp.json\`)
- \`orchestra_board\`: Manage \`docs/agent-team/board.json\` cards (\`list\`, \`init\`, \`add\`, \`start\`, \`update\`, \`check\`).
- \`orchestra_skill_route\`: Scan installed skills and route multi-step subtasks.
- \`orchestra_memory_slice\`: Recall scoped shared memory from \`~/.agents/memory\` before planning.
- \`orchestra_memory_propose\`: Propose redacted candidate notes into \`~/.agents/memory/inbox/\`.
- \`orchestra_emit_event\`: Emit host-scoped dispatch telemetry into \`~/.orchestra-kit/telemetry/events/codex/\`.
- \`orchestra_panel_url\`: Launch or reuse the standalone Codex-scoped Orchestra Dispatch panel.

## Mandatory Dispatch Panel Rule
Whenever Orchestra Kit is enabled and used in Codex, ALWAYS call \`orchestra_panel_url\` (\`ensureRunning: true\`) at the start of every task. If \`displayVerified\` is \`false\` (\`activeClients === 0\`), open or focus the returned \`url\` in Codex's built-in browser and confirm \`displayVerified: true\` by calling \`orchestra_panel_url\` (\`ensureRunning: false\`). Pass \`openExternal: true\` only when no built-in browser is available.

## Standalone Dispatch Panel
\`\`\`sh
node ./scripts/panel.mjs --host codex
\`\`\`
(Add \`--open\` only as a fallback when no built-in browser is available.)

## Maintenance SOP (Hub-and-Spoke)
When diagnosing or fixing Codex issues, follow \`CONTRIBUTING.md\` in the source repo: never hot-edit \`~/.codex/plugins/cache/\`; edit only \`lib/adapters/transcripts/codex.mjs\`, \`targets/codex.mjs\`, and \`tests/adapter-codex.test.mjs\` directly, and escalate shared-core issues with redacted samples and a failing test case.
`;
}

export function buildCodex({ root, out }) {
  syncLicenses(root);
  prepareOutDir(out);

  const rootManifest = readRootManifest(root);
  const manifest = buildCodexManifest(rootManifest);

  writeJson(path.join(out, 'plugin.json'), manifest);
  writeJson(path.join(out, '.codex-plugin', 'plugin.json'), manifest);
  writeJson(path.join(out, '.claude-plugin', 'plugin.json'), manifest);
  writeJson(path.join(out, '.mcp.json'), buildMcpConfig('codex'));
  writeJson(path.join(out, 'hooks', 'hooks.json'), buildHookBridgeConfig('codex'));
  writeText(path.join(out, 'AGENTS.snippet.md'), buildAgentsSnippet());

  compileAgents(root, 'codex', path.join(out, 'agents'));
  copyRuntimeFiles(root, out, { scripts: DEFAULT_RUNTIME_SCRIPTS });

  return { target: 'codex', out };
}

export function verifyCodex(out) {
  const errors = verifyBundleLayout(out, REQUIRED_FILES, FORBIDDEN_BUNDLE_ITEMS);
  const mcpPath = path.join(out, '.mcp.json');
  if (fs.existsSync(mcpPath)) {
    try {
      const mcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
      const srv = mcp?.mcpServers?.['orchestra-kit'];
      if (srv?.env?.ORCHESTRA_KIT_HOST_SCOPE !== 'codex') {
        errors.push('.mcp.json: ORCHESTRA_KIT_HOST_SCOPE must be "codex"');
      }
    } catch (err) {
      errors.push(`.mcp.json invalid JSON: ${err.message}`);
    }
  }
  return errors;
}
