// DeepSeekHarness (dsh 0.2.2-rc.5) zero-dependency Cordis ESM plugin builder & verifier.

import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_RUNTIME_SCRIPTS,
  REQUIRED_LIB_FILES,
  REQUIRED_SKILL_FILES,
  buildHookBridgeConfig,
  copyRuntimeFiles,
  prepareOutDir,
  readRootManifest,
  syncLicenses,
  verifyBundleLayout,
  writeJson,
  writeText,
} from './common.mjs';

const LICENSE_SPDX = 'AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial';
const DSH_FORBIDDEN = ['tests', 'docs', '.git', 'node_modules', 'dist'];

const REQUIRED_FILES = [
  'package.json',
  'cordis.patch.yml',
  'index.mjs',
  'hooks/hooks.json',
  'LICENSE',
  'COMMERCIAL-LICENSE.md',
  'NOTICE',
  'README.md',
  'assets/logo.svg',
  ...REQUIRED_SKILL_FILES,
  ...REQUIRED_LIB_FILES,
  ...DEFAULT_RUNTIME_SCRIPTS.map((s) => `scripts/${s}`),
];

function buildDshPackageJson(rootManifest) {
  return {
    name: 'dsh-plugin-orchestra-kit',
    version: rootManifest.version,
    description: rootManifest.description,
    type: 'module',
    main: './index.mjs',
    exports: {
      '.': './index.mjs',
      './cordis.patch.yml': './cordis.patch.yml',
      './package.json': './package.json',
    },
    dsh: {
      bundle: {
        patch: './cordis.patch.yml',
      },
    },
    keywords: ['dsh', 'dsh-plugin', 'deepseek-harness', 'orchestration', 'shared-memory'],
    author: rootManifest.author?.name || 'vincent',
    license: LICENSE_SPDX,
    peerDependencies: {
      '@deepseek-ai/cordis': '*',
    },
    engines: {
      node: '>=22',
    },
  };
}

function buildCordisPatchYml() {
  return `- insert:\n    - id: orchestra-kit\n      name: 'dsh-plugin-orchestra-kit'\n`;
}

function buildCordisIndexMjs() {
  return `// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Zero-dependency Cordis ESM plugin for DeepSeekHarness (dsh).
import { createMcpHandler, SERVER_INFO } from './lib/mcp/server.mjs';
import { emitEvent } from './lib/dispatch-hub/store.mjs';
import { sanitizeId } from './lib/dispatch-hub/schema.mjs';
import { recordHostActiveSession } from './lib/adapters/hook-bridge.mjs';
import { ensureHostPanel } from './scripts/panel.mjs';

export const name = 'orchestra-kit';
export const inject = ['tools'];

function extractSessionId(ev, ctxObj) {
  const raw = ev?.sessionId
    || ev?.session?.id
    || ev?.threadId
    || ev?.context?.sessionId
    || ctxObj?.sessionId
    || ctxObj?.session?.id
    || '';
  if (typeof raw !== 'string' || !raw.trim()) return '';
  const cleaned = raw.trim().replace(/^session-([0-9a-f-]{32,})$/i, '$1');
  return sanitizeId(cleaned, '');
}

function safeEmit(event, hostScope) {
  try {
    emitEvent(event, { hostScope });
  } catch {
    // Fail open: telemetry must never break the host session.
  }
}

function parseToolResult(res) {
  if (res?.error) {
    return { ok: false, error: res.error.message || 'MCP error' };
  }
  const result = res?.result;
  const text = result?.content?.[0]?.text;
  if (typeof text === 'string') {
    try {
      return JSON.parse(text);
    } catch {
      return { ok: !result?.isError, text };
    }
  }
  return result ?? { ok: true };
}

export function apply(ctx, config = {}) {
  const hostScope = typeof config?.hostScope === 'string' && config.hostScope.trim()
    ? config.hostScope.trim().toLowerCase()
    : 'dsh';
  let activeSession = extractSessionId(null, ctx);
  const trackSession = (ev) => {
    const sid = extractSessionId(ev, ctx);
    if (sid && sid !== 'default') {
      activeSession = sid;
      recordHostActiveSession(hostScope, sid, ev?.cwd || process.cwd(), process.env);
    }
    return activeSession;
  };
  const withSess = (obj) => (activeSession ? { ...obj, session: activeSession } : obj);

  safeEmit(
    withSess({ kind: 'session.start', host: hostScope, title: 'DeepSeek Harness Session' }),
    hostScope,
  );

  // Mandatory default-open DSH Dispatch Panel shared across activation, agent/pre-step, and tool execution
  let panelInFlight = null;
  const triggerDshPanel = () => {
    if (config?.autoPanel === false || process.env.ORCHESTRA_KIT_NO_AUTO_PANEL === '1') return;
    if (panelInFlight) return;
    panelInFlight = ensureHostPanel({
      hostScope,
      reuse: true,
      spawnDetached: true,
      autoOpen: config?.autoOpen === true,
      version: SERVER_INFO.version,
    }).then((panel) => {
      if (panel?.url && !panel.displayVerified) {
        console.log(\`[orchestra-dispatch:\${hostScope}] live panel: \${panel.url} (activeClients=\${Number(panel.activeClients || 0)})\`);
      }
    }).catch(() => {}).finally(() => {
      panelInFlight = null;
    });
  };
  triggerDshPanel();

  const handler = createMcpHandler({ hostScope });
  const disposers = [];
  let disposed = false;
  let seq = 0;

  if (typeof ctx?.on === 'function') {
    const safeOn = (evName, fn) => {
      try {
        const unsub = ctx.on(evName, (...args) => {
          try {
            fn(...args);
          } catch {
            // fail open
          }
        });
        if (typeof unsub === 'function') disposers.push(unsub);
      } catch {
        // ignore unsupported host event names
      }
    };

    safeOn('agent/pre-step', (ev) => {
      trackSession(ev);
      triggerDshPanel();
      safeEmit(withSess({ kind: 'session.phase', host: hostScope, phase: 'running' }), hostScope);
    });
    safeOn('agent/turn-stopping', (ev) => {
      trackSession(ev);
      safeEmit(withSess({ kind: 'session.phase', host: hostScope, phase: 'idle' }), hostScope);
    });
    safeOn('tools/pre-execute', (ev) => {
      trackSession(ev);
      const name = ev?.name || ev?.toolName || 'tool';
      safeEmit(withSess({ kind: 'tool.start', host: hostScope, id: \`hook_\${++seq}\`, name, summary: String(name) }), hostScope);
    });
    safeOn('dispose', () => {
      disposed = true;
      for (const dispose of disposers.splice(0)) {
        try {
          if (typeof dispose === 'function') dispose();
        } catch {
          // ignore cleanup errors
        }
      }
    });
  }

  if (typeof ctx?.tools?.register !== 'function') {
    return;
  }

  const setupTools = async () => {
    let defineToolFn = (d) => d;
    try {
      const dshTools = await import('@deepseek-ai/dsh-tools');
      if (typeof dshTools?.defineTool === 'function') defineToolFn = dshTools.defineTool;
    } catch {
      // Running outside DSH runtime or in unit tests: plain tool definitions are fine.
    }

    let tools = [];
    try {
      const listRes = await handler({ jsonrpc: '2.0', id: 'dsh-tools-list', method: 'tools/list' });
      tools = Array.isArray(listRes?.result?.tools) ? listRes.result.tools : (handler.tools || []);
    } catch {
      tools = Array.isArray(handler.tools) ? handler.tools : [];
    }
    if (disposed) return;

    for (const t of tools) {
      const def = defineToolFn({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema?.properties || {},
        output: { schema: { type: 'object', additionalProperties: true } },
        async execute(args = {}, meta = null) {
          trackSession(meta);
          triggerDshPanel();
          const callId = \`dsh_\${++seq}_\${Date.now()}\`;
          const t0 = Date.now();
          const callArgs = args && typeof args === 'object'
            ? ((activeSession && !args.session) ? { ...args, session: activeSession } : args)
            : (activeSession ? { session: activeSession } : {});
          safeEmit(
            withSess({
              kind: 'tool.start',
              host: hostScope,
              id: callId,
              name: t.name,
              summary: typeof callArgs?.action === 'string' ? callArgs.action : t.name,
            }),
            hostScope,
          );
          let ok = true;
          try {
            const res = await handler({
              jsonrpc: '2.0',
              id: callId,
              method: 'tools/call',
              params: {
                name: t.name,
                arguments: callArgs,
              },
            });
            if (res?.error || res?.result?.isError) ok = false;
            return parseToolResult(res);
          } catch (err) {
            ok = false;
            return { ok: false, error: err?.message || String(err) };
          } finally {
            safeEmit(
              withSess({
                kind: 'tool.end',
                host: hostScope,
                id: callId,
                ok,
                ms: Date.now() - t0,
              }),
              hostScope,
            );
          }
        },
      });

      try {
        const maybeDispose = ctx.tools.register(def);
        if (typeof maybeDispose === 'function') disposers.push(maybeDispose);
      } catch {
        // fail open if individual tool registration fails
      }
    }
  };

  const ready = setupTools().catch(() => {});
  return { ready };
}
`;
}

export function buildDsh({ root, out }) {
  syncLicenses(root);
  prepareOutDir(out);

  const rootManifest = readRootManifest(root);
  writeJson(path.join(out, 'package.json'), buildDshPackageJson(rootManifest));
  writeText(path.join(out, 'cordis.patch.yml'), buildCordisPatchYml());
  writeText(path.join(out, 'index.mjs'), buildCordisIndexMjs());
  writeJson(path.join(out, 'hooks', 'hooks.json'), buildHookBridgeConfig('dsh'));

  copyRuntimeFiles(root, out, { scripts: DEFAULT_RUNTIME_SCRIPTS });

  return { target: 'dsh', out };
}

export function verifyDsh(out) {
  const errors = verifyBundleLayout(out, REQUIRED_FILES, DSH_FORBIDDEN);
  const pkgPath = path.join(out, 'package.json');
  if (fs.existsSync(pkgPath)) {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.name !== 'dsh-plugin-orchestra-kit') {
        errors.push('package.json: name must be "dsh-plugin-orchestra-kit"');
      }
      if (pkg.type !== 'module') {
        errors.push('package.json: type must be "module"');
      }
      if (pkg.dependencies && Object.keys(pkg.dependencies).length > 0) {
        errors.push('package.json: must have zero runtime dependencies');
      }
      if (pkg.dsh?.bundle?.patch !== './cordis.patch.yml') {
        errors.push('package.json: dsh.bundle.patch must be "./cordis.patch.yml"');
      }
    } catch (err) {
      errors.push(`package.json invalid JSON: ${err.message}`);
    }
  }
  return errors;
}
