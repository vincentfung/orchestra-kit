// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Antigravity target builder & verifier (clean-room layout matching v1.3.0 / 2.0.0-alpha.2).

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_SCRIPTS,
  FORBIDDEN_BUNDLE_ITEMS,
  REQUIRED_AGENT_NAMES,
  REQUIRED_LIB_FILES,
  REQUIRED_SKILL_FILES,
  compileAgents,
  copyRuntimeFiles,
  copyTree,
  prepareOutDir,
  syncLicenses,
  verifyBundleLayout,
} from './common.mjs';

const REQUIRED_FILES = [
  'plugin.json',
  'hooks.json',
  'LICENSE',
  'COMMERCIAL-LICENSE.md',
  'NOTICE',
  'README.md',
  'assets/logo.svg',
  'sidecars/dispatch-monitor/sidecar.json',
  'sidecars/dispatch-monitor/main.mjs',
  ...REQUIRED_AGENT_NAMES.map((n) => `agents/${n}.md`),
  ...REQUIRED_SKILL_FILES,
  ...REQUIRED_LIB_FILES,
  ...DEFAULT_RUNTIME_SCRIPTS.map((s) => `scripts/${s}`),
];

export function buildAntigravity({ root, out }) {
  syncLicenses(root);
  prepareOutDir(out);

  fs.copyFileSync(path.join(root, 'plugin.json'), path.join(out, 'plugin.json'));
  fs.copyFileSync(path.join(root, 'hooks.json'), path.join(out, 'hooks.json'));
  copyTree(
    path.join(root, 'sidecars', 'dispatch-monitor'),
    path.join(out, 'sidecars', 'dispatch-monitor'),
  );
  compileAgents(root, 'antigravity', path.join(out, 'agents'));
  copyRuntimeFiles(root, out, { scripts: DEFAULT_RUNTIME_SCRIPTS });

  return { target: 'antigravity', out };
}

export function verifyAntigravity(out) {
  const errors = verifyBundleLayout(out, REQUIRED_FILES, FORBIDDEN_BUNDLE_ITEMS);
  const hooksPath = path.join(out, 'hooks.json');
  if (fs.existsSync(hooksPath)) {
    try {
      const hooks = JSON.parse(fs.readFileSync(hooksPath, 'utf8'));
      if (hooks?.['team-dispatch-telemetry']?.enabled !== false) {
        errors.push('hooks.json: team-dispatch-telemetry.enabled must be false on antigravity');
      }
    } catch (err) {
      errors.push(`hooks.json invalid JSON: ${err.message}`);
    }
  }
  return errors;
}
