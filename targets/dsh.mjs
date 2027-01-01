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

const WATERFALL_EVENTS = new Set([
  'agent/pre-step',
  'tools/pre-execute',
  'tools/execute',
  'tools/post-execute',
]);
const SCALAR_SCHEMA_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'null']);
const MAX_ACTIVE_HOOK_CALLS = 256;

function safeGet(obj, ...keys) {
  let cur = obj;
  for (const key of keys) {
    if (cur === null || cur === undefined) return undefined;
    try {
      cur = cur[key];
    } catch {
      return undefined;
    }
  }
  return cur;
}

function extractSessionId(ev, ctxObj) {
  const candidates = [
    safeGet(ev, 'agent', 'session', 'id'),
    safeGet(ev, 'session', 'id'),
    safeGet(ev, 'sessionId'),
    safeGet(ev, 'threadId'),
    safeGet(ev, 'context', 'sessionId'),
    safeGet(ev, 'agent', 'sessionId'),
    safeGet(ctxObj, 'sessionId'),
    safeGet(ctxObj, 'session', 'id'),
  ];
  const raw = candidates.find((v) => typeof v === 'string' && v.trim()) || '';
  if (!raw) return '';
  const cleaned = raw.trim().replace(/^session-([0-9a-f-]{32,})$/i, '$1');
  return sanitizeId(cleaned, '');
}

function appendConstraintHint(description, node) {
  const hints = [];
  if (typeof node.minimum === 'number' && typeof node.maximum === 'number') {
    hints.push(\`[\${node.minimum}..\${node.maximum}]\`);
  } else if (typeof node.minimum === 'number') {
    hints.push(\`[>=\${node.minimum}]\`);
  } else if (typeof node.maximum === 'number') {
    hints.push(\`[<=\${node.maximum}]\`);
  }
  if (typeof node.exclusiveMinimum === 'number') hints.push(\`[>\${node.exclusiveMinimum}]\`);
  if (typeof node.exclusiveMaximum === 'number') hints.push(\`[<\${node.exclusiveMaximum}]\`);
  if (typeof node.minLength === 'number' && typeof node.maxLength === 'number') {
    hints.push(\`[len \${node.minLength}..\${node.maxLength}]\`);
  } else if (typeof node.minLength === 'number') {
    hints.push(\`[len >=\${node.minLength}]\`);
  } else if (typeof node.maxLength === 'number') {
    hints.push(\`[len <=\${node.maxLength}]\`);
  }
  if (!hints.length) return description;
  const base = typeof description === 'string' ? description.trim() : '';
  const suffix = hints.join(' ');
  return base ? \`\${base} \${suffix}\` : suffix;
}

function copyDshAnnotations(src, dst) {
  const desc = appendConstraintHint(src.description, src);
  if (typeof desc === 'string') dst.description = desc;
  if (Object.hasOwn(src, 'title')) dst.title = src.title;
  if (Object.hasOwn(src, 'default')) dst.default = src.default;
  if (Object.hasOwn(src, 'examples')) dst.examples = src.examples;
}

function convertSchemaNode(raw, { isProperty = false, isRequired = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    const fallback = { type: 'json' };
    if (isProperty && isRequired) fallback.required = true;
    return fallback;
  }

  const dst = {};
  copyDshAnnotations(raw, dst);
  if (isProperty && isRequired) dst.required = true;

  if (Array.isArray(raw.oneOf) && raw.oneOf.length >= 2) {
    dst.oneOf = raw.oneOf.map((branch) => convertSchemaNode(branch));
    return dst;
  }
  if (Array.isArray(raw.type) && raw.type.length >= 2) {
    const branches = raw.type
      .filter((t) => typeof t === 'string')
      .map((t) => convertSchemaNode({ ...raw, type: t }));
    if (branches.length >= 2) {
      dst.oneOf = branches;
      return dst;
    }
  }

  const nodeType = typeof raw.type === 'string' ? raw.type : undefined;
  if (nodeType === 'object') {
    dst.type = 'object';
    dst.additionalProperties = typeof raw.additionalProperties === 'boolean' ? raw.additionalProperties : true;
    if (raw.properties && typeof raw.properties === 'object' && !Array.isArray(raw.properties)) {
      const reqSet = new Set(Array.isArray(raw.required) ? raw.required : []);
      const props = {};
      for (const [key, propSchema] of Object.entries(raw.properties)) {
        props[key] = convertSchemaNode(propSchema, { isProperty: true, isRequired: reqSet.has(key) });
      }
      dst.properties = props;
    }
    return dst;
  }

  if (nodeType === 'array') {
    dst.type = 'array';
    if (raw.items && typeof raw.items === 'object' && !Array.isArray(raw.items)) {
      dst.items = convertSchemaNode(raw.items);
    }
    return dst;
  }

  if (nodeType && SCALAR_SCHEMA_TYPES.has(nodeType)) {
    dst.type = nodeType;
    if (Array.isArray(raw.enum) && raw.enum.length > 0) {
      dst.enum = raw.enum.slice();
    }
    if (Object.hasOwn(raw, 'const')) {
      dst.const = raw.const;
    }
    return dst;
  }

  dst.type = 'json';
  return dst;
}

function convertMcpParameters(inputSchema) {
  const props = inputSchema && typeof inputSchema.properties === 'object' && !Array.isArray(inputSchema.properties)
    ? inputSchema.properties
    : {};
  const reqSet = new Set(Array.isArray(inputSchema?.required) ? inputSchema.required : []);
  const out = {};
  for (const [key, propSchema] of Object.entries(props)) {
    out[key] = convertSchemaNode(propSchema, { isProperty: true, isRequired: reqSet.has(key) });
  }
  return out;
}

function extractNumericBounds(schema) {
  if (!schema || typeof schema !== 'object' || Array.isArray(schema)) return null;
  const bounds = {};
  let hasAny = false;
  if (typeof schema.minimum === 'number') { bounds.minimum = schema.minimum; hasAny = true; }
  if (typeof schema.maximum === 'number') { bounds.maximum = schema.maximum; hasAny = true; }
  if (typeof schema.exclusiveMinimum === 'number') { bounds.exclusiveMinimum = schema.exclusiveMinimum; hasAny = true; }
  if (typeof schema.exclusiveMaximum === 'number') { bounds.exclusiveMaximum = schema.exclusiveMaximum; hasAny = true; }
  return hasAny ? bounds : null;
}

function assertNumericBounds(schema, value, label = 'args') {
  if (!schema || typeof schema !== 'object' || value === undefined || value === null) return;
  if (typeof value === 'number') {
    const b = extractNumericBounds(schema);
    if (b) {
      if (b.minimum !== undefined && value < b.minimum) {
        throw new RangeError(\`\${label} must be >= \${b.minimum} (got \${value})\`);
      }
      if (b.maximum !== undefined && value > b.maximum) {
        throw new RangeError(\`\${label} must be <= \${b.maximum} (got \${value})\`);
      }
      if (b.exclusiveMinimum !== undefined && value <= b.exclusiveMinimum) {
        throw new RangeError(\`\${label} must be > \${b.exclusiveMinimum} (got \${value})\`);
      }
      if (b.exclusiveMaximum !== undefined && value >= b.exclusiveMaximum) {
        throw new RangeError(\`\${label} must be < \${b.exclusiveMaximum} (got \${value})\`);
      }
    }
    return;
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      assertNumericBounds(schema.items, value[i], \`\${label}[\${i}]\`);
    }
    return;
  }
  if (typeof value === 'object' && !Array.isArray(value) && schema.properties && typeof schema.properties === 'object') {
    for (const [k, propSchema] of Object.entries(schema.properties)) {
      if (Object.hasOwn(value, k)) {
        assertNumericBounds(propSchema, value[k], \`\${label}.\${k}\`);
      }
    }
  }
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
      const cwd = safeGet(ev, 'agent', 'session', 'header', 'cwd')
        || safeGet(ev, 'cwd')
        || process.cwd();
      recordHostActiveSession(hostScope, sid, typeof cwd === 'string' && cwd ? cwd : process.cwd(), process.env);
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
  const activeHookCalls = new Map();
  let disposed = false;
  let seq = 0;

  const rememberHookCall = (id, entry) => {
    if (activeHookCalls.size >= MAX_ACTIVE_HOOK_CALLS) {
      const oldest = activeHookCalls.keys().next().value;
      if (oldest !== undefined) activeHookCalls.delete(oldest);
    }
    activeHookCalls.set(id, entry);
  };

  if (typeof safeGet(ctx, 'on') === 'function') {
    const safeOn = (evName, fn) => {
      try {
        const isWaterfall = WATERFALL_EVENTS.has(evName);
        const unsub = ctx.on(evName, (...args) => {
          try {
            fn(...args);
          } catch {
            // fail open
          }
          if (isWaterfall) {
            const next = args[args.length - 1];
            if (typeof next === 'function') return next();
          }
          return undefined;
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
      const rawCallId = safeGet(ev, 'callId') || safeGet(ev, 'id') || '';
      const callId = rawCallId ? String(rawCallId) : \`hook_\${++seq}\`;
      const name = safeGet(ev, 'name') || safeGet(ev, 'toolName') || 'tool';
      rememberHookCall(callId, { startedAt: Date.now(), name });
      safeEmit(withSess({ kind: 'tool.start', host: hostScope, id: callId, name, summary: String(name) }), hostScope);
    });
    safeOn('tools/result', (exec, result) => {
      trackSession(exec);
      const rawCallId = safeGet(exec, 'callId') || safeGet(exec, 'id') || '';
      if (!rawCallId) return;
      const callId = String(rawCallId);
      const pending = activeHookCalls.get(callId);
      if (!pending) return;
      activeHookCalls.delete(callId);
      const ok = safeGet(result, 'isError') !== true && !safeGet(result, 'error');
      const ms = Math.max(0, Date.now() - pending.startedAt);
      safeEmit(withSess({ kind: 'tool.end', host: hostScope, id: callId, ok, ms }), hostScope);
    });
    safeOn('dispose', () => {
      disposed = true;
      activeHookCalls.clear();
      for (const dispose of disposers.splice(0)) {
        try {
          if (typeof dispose === 'function') dispose();
        } catch {
          // ignore cleanup errors
        }
      }
    });
  }

  if (typeof safeGet(ctx, 'tools', 'register') !== 'function') {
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
    if (disposed) return { registeredCount: 0, total: tools.length, failures: [] };

    let registeredCount = 0;
    const failures = [];

    for (const t of tools) {
      try {
        const def = defineToolFn({
          name: t.name,
          description: t.description,
          parameters: convertMcpParameters(t.inputSchema),
          output: {
            schema: { type: 'object', additionalProperties: true },
            render(_args, value) {
              return [{
                type: 'text',
                text: typeof value === 'string' ? value : JSON.stringify(value ?? null, null, 2),
              }];
            },
          },
          async execute(args = {}, exec = null) {
            trackSession(exec);
            triggerDshPanel();
            assertNumericBounds(t.inputSchema, args);
            const metaCallId = safeGet(exec, 'callId') || safeGet(exec, 'id') || '';
            const trackedByHook = Boolean(metaCallId && activeHookCalls.has(String(metaCallId)));
            const callId = metaCallId ? String(metaCallId) : \`dsh_\${++seq}_\${Date.now()}\`;
            const t0 = Date.now();
            const callArgs = args && typeof args === 'object'
              ? ((activeSession && !args.session) ? { ...args, session: activeSession } : args)
              : (activeSession ? { session: activeSession } : {});
            if (!trackedByHook) {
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
            }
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
              if (!trackedByHook) {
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
            }
          },
        });

        const maybeDispose = ctx.tools.register(def);
        if (typeof maybeDispose === 'function') disposers.push(maybeDispose);
        registeredCount += 1;
      } catch (err) {
        failures.push({ name: t?.name || 'unknown', error: err?.message || String(err) });
      }
    }

    if (tools.length > 0 && registeredCount === 0) {
      console.warn(\`[orchestra-dispatch:\${hostScope}] registered 0/\${tools.length} tools; failures=\${failures.map((f) => \`\${f.name}: \${f.error}\`).join('; ')}\`);
    } else if (failures.length > 0) {
      console.warn(\`[orchestra-dispatch:\${hostScope}] registered \${registeredCount}/\${tools.length} tools; failed=\${failures.map((f) => f.name).join(', ')}\`);
    }

    return { registeredCount, total: tools.length, failures };
  };

  const ready = setupTools().catch((err) => ({
    registeredCount: 0,
    total: 0,
    failures: [{ name: 'setupTools', error: err?.message || String(err) }],
  }));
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
