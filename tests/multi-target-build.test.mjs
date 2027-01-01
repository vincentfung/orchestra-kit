// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTarget, defaultTargetOut, resolveTargets } from '../targets/index.mjs';
import { verifyTargetBundle } from '../scripts/check-bundle.mjs';
import { installCodex, installForHost, installZcode, packDshTarball } from '../scripts/install.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let tmp;

before(() => {
  tmp = makeTempDir('multi-target-test-');
});

after(() => removeDir(tmp));

describe('multi-target compiler, verification, Cordis entry, and safe installer', () => {
  test('builds and verifies all 4 targets cleanly with zero leaked dev files or personal paths', () => {
    assert.deepEqual(resolveTargets('all'), ['antigravity', 'codex', 'zcode', 'dsh']);
    assert.deepEqual(resolveTargets('agy,deepseek-harness'), ['antigravity', 'dsh']);
    assert.ok(defaultTargetOut(ROOT, 'dsh').endsWith(path.join('dist', 'dsh', 'dsh-plugin-orchestra-kit')));

    const targets = ['antigravity', 'codex', 'zcode', 'dsh'];
    for (const target of targets) {
      const out = path.join(tmp, 'builds', target, target === 'dsh' ? 'dsh-plugin-orchestra-kit' : 'orchestra-kit');
      const info = buildTarget({ root: ROOT, target, out });
      assert.equal(info.target, target);
      assert.deepEqual(verifyTargetBundle(target, out), [], `${target} bundle failed verification`);
      assert.ok(!fs.existsSync(path.join(out, 'tests')));
      assert.ok(!fs.existsSync(path.join(out, 'docs')));
    }

    // Spot-check Codex target files
    const codexOut = path.join(tmp, 'builds', 'codex', 'orchestra-kit');
    assert.ok(fs.existsSync(path.join(codexOut, '.codex-plugin', 'plugin.json')));
    assert.ok(fs.existsSync(path.join(codexOut, '.claude-plugin', 'plugin.json')));
    assert.ok(fs.existsSync(path.join(codexOut, 'AGENTS.snippet.md')));
    const codexMcp = JSON.parse(fs.readFileSync(path.join(codexOut, '.mcp.json'), 'utf8'));
    assert.deepEqual(codexMcp.mcpServers['orchestra-kit'].args, ['./lib/mcp/server.mjs', '--host', 'codex', '--auto-panel']);
    const codexHooks = JSON.parse(fs.readFileSync(path.join(codexOut, 'hooks', 'hooks.json'), 'utf8'));
    assert.match(codexHooks.hooks.SessionStart[0].hooks[0].command, /--ensure-panel/);
    assert.match(fs.readFileSync(path.join(codexOut, 'AGENTS.snippet.md'), 'utf8'), /Mandatory Dispatch Panel Rule/i);

    // Spot-check Zcode target files
    const zcodeOut = path.join(tmp, 'builds', 'zcode', 'orchestra-kit');
    const zManifest = JSON.parse(fs.readFileSync(path.join(zcodeOut, '.zcode-plugin', 'plugin.json'), 'utf8'));
    assert.equal(zManifest.name, 'orchestra-kit');
    assert.equal(zManifest.skills, 'skills');
    assert.deepEqual(zManifest.mcpServers['orchestra-kit'].args, ['${CLAUDE_PLUGIN_ROOT}/lib/mcp/server.mjs', '--host', 'zcode', '--auto-panel']);
    assert.equal(zManifest.mcpServers['orchestra-kit'].cwd, '${CLAUDE_PROJECT_DIR}');
    const zHooks = JSON.parse(fs.readFileSync(path.join(zcodeOut, 'hooks', 'hooks.json'), 'utf8'));
    assert.match(zHooks.hooks.SessionStart[0].hooks[0].command, /\$\{CLAUDE_PLUGIN_ROOT\}\/scripts\/hook-bridge\.mjs/);
    assert.match(zHooks.hooks.SessionStart[0].hooks[0].command, /--ensure-panel/);
    const zReviewer = fs.readFileSync(path.join(zcodeOut, 'agents', 'team-reviewer.md'), 'utf8');
    assert.match(zReviewer, /tools:\s*\[Read,\s*Grep,\s*Glob,\s*Bash\]/);
    assert.match(zReviewer, /readonly:\s*true/);

    // Spot-check Antigravity mandatory rule in SKILL.md
    const agyOut = path.join(tmp, 'builds', 'antigravity', 'orchestra-kit');
    assert.match(fs.readFileSync(path.join(agyOut, 'skills', 'orchestra-kit', 'SKILL.md'), 'utf8'), /Mandatory panel rule/i);
  });

  test('DeepSeekHarness Cordis ESM plugin loads with zero deps and registers 6 host-scoped tools', async () => {
    const dshOut = path.join(tmp, 'builds', 'dsh-cordis', 'dsh-plugin-orchestra-kit');
    buildTarget({ root: ROOT, target: 'dsh', out: dshOut });

    const pkg = JSON.parse(fs.readFileSync(path.join(dshOut, 'package.json'), 'utf8'));
    assert.equal(pkg.name, 'dsh-plugin-orchestra-kit');
    assert.equal(pkg.dependencies, undefined);
    assert.equal(pkg.dsh?.bundle?.patch, './cordis.patch.yml');

    const tgz = packDshTarball(dshOut);
    assert.ok(fs.existsSync(tgz));

    const mod = await import(pathToFileURL(path.join(dshOut, 'index.mjs')).href);
    assert.equal(mod.name, 'orchestra-kit');
    const dshIndexSrc = fs.readFileSync(path.join(dshOut, 'index.mjs'), 'utf8');
    assert.equal((dshIndexSrc.match(/triggerDshPanel\(\);/g) || []).length, 3, 'expected triggerDshPanel in apply, agent/pre-step, and execute');
    assert.match(dshIndexSrc, /export const inject = \['tools'\];/);
    assert.match(dshIndexSrc, /version:\s*SERVER_INFO\.version/);

    const registered = [];
    const handlers = {};
    const mockCtx = {
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      on: (ev, fn) => { handlers[ev] = fn; },
    };

    const prevHome = process.env.ORCHESTRA_KIT_HOME;
    const prevNoOpen = process.env.ORCHESTRA_KIT_NO_AUTO_OPEN;
    const prevNoPanel = process.env.ORCHESTRA_KIT_NO_AUTO_PANEL;
    process.env.ORCHESTRA_KIT_HOME = path.join(tmp, 'dsh-home');
    process.env.ORCHESTRA_KIT_NO_AUTO_OPEN = '1';
    process.env.ORCHESTRA_KIT_NO_AUTO_PANEL = '1';
    try {
      const applied = mod.apply(mockCtx, { hostScope: 'dsh' });
      assert.equal(typeof applied?.ready?.then, 'function');
      await applied.ready;
      assert.equal(registered.length, 7);
      assert.ok(registered.some((t) => t.name === 'orchestra_panel_url'));
      assert.ok(registered.some((t) => t.name === 'orchestra_memory_sync'));
      assert.ok(registered.some((t) => t.name === 'orchestra_board'));

      const emitTool = registered.find((t) => t.name === 'orchestra_emit_event');
      const res = await emitTool.execute({ kind: 'note', session: 'dsh-mock-1', payload: { text: 'hello dsh' } });
      assert.equal(res.ok, true);
      assert.ok(fs.existsSync(path.join(tmp, 'dsh-home', 'telemetry', 'events', 'dsh', 'dsh-mock-1.ndjson')));

      // Cordis lifecycle events extract sessionId, record active-sessions-dsh.json, and bind telemetry
      const dshSid = '11111111-2222-3333-4444-555555555555';
      handlers['agent/pre-step']?.({ sessionId: `session-${dshSid}`, cwd: ROOT });
      assert.ok(fs.existsSync(path.join(tmp, 'dsh-home', 'telemetry', 'events', 'dsh', `${dshSid}.ndjson`)));
      const activeHint = JSON.parse(fs.readFileSync(path.join(tmp, 'dsh-home', 'telemetry', 'active-sessions-dsh.json'), 'utf8'));
      assert.equal(activeHint.latest.session, dshSid);

      // Dispose cleanup does not throw
      handlers.dispose?.();
    } finally {
      if (prevHome === undefined) delete process.env.ORCHESTRA_KIT_HOME;
      else process.env.ORCHESTRA_KIT_HOME = prevHome;
      if (prevNoOpen === undefined) delete process.env.ORCHESTRA_KIT_NO_AUTO_OPEN;
      else process.env.ORCHESTRA_KIT_NO_AUTO_OPEN = prevNoOpen;
      if (prevNoPanel === undefined) delete process.env.ORCHESTRA_KIT_NO_AUTO_PANEL;
      else process.env.ORCHESTRA_KIT_NO_AUTO_PANEL = prevNoPanel;
    }
  });

  test('DeepSeekHarness Cordis plugin handles throwing Proxy ctx, waterfall next(), nested session, paired callId, per-tool failure isolation, output.render, and numeric bounds', async () => {
    const dshOut = path.join(tmp, 'builds', 'dsh-hardened', 'dsh-plugin-orchestra-kit');
    buildTarget({ root: ROOT, target: 'dsh', out: dshOut });
    const mod = await import(`${pathToFileURL(path.join(dshOut, 'index.mjs')).href}?hardened=1`);

    const handlers = {};
    const registered = [];
    const registerCalls = [];
    const rawCtx = {
      tools: {
        register: (tool) => {
          registerCalls.push(tool.name);
          if (tool.name === 'orchestra_memory_sync') {
            throw new Error('simulated duplicate tool');
          }
          registered.push(tool);
          return () => {};
        },
      },
      on: (ev, fn) => {
        handlers[ev] = fn;
        return () => {};
      },
    };
    const cordisProxyCtx = new Proxy(rawCtx, {
      get(target, prop) {
        if (prop === 'sessionId' || prop === 'session') {
          throw new Error(`cannot get property "${String(prop)}" without inject`);
        }
        return target[prop];
      },
    });

    const home = path.join(tmp, 'dsh-hardened-home');
    const prevHome = process.env.ORCHESTRA_KIT_HOME;
    const prevNoOpen = process.env.ORCHESTRA_KIT_NO_AUTO_OPEN;
    const prevNoPanel = process.env.ORCHESTRA_KIT_NO_AUTO_PANEL;
    process.env.ORCHESTRA_KIT_HOME = home;
    process.env.ORCHESTRA_KIT_NO_AUTO_OPEN = '1';
    process.env.ORCHESTRA_KIT_NO_AUTO_PANEL = '1';
    try {
      const applied = mod.apply(cordisProxyCtx, { hostScope: 'dsh' });
      const setupSummary = await applied.ready;
      assert.equal(registerCalls.length, 7);
      assert.equal(registered.length, 6);
      assert.equal(setupSummary.registeredCount, 6);
      assert.equal(setupSummary.failures.length, 1);
      assert.equal(setupSummary.failures[0].name, 'orchestra_memory_sync');

      // Waterfall forwarding preserves return values across all waterfall events
      const nestedSid = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
      const nestedEv = {
        agent: {
          session: {
            id: `session-${nestedSid}`,
            header: { cwd: ROOT },
          },
        },
      };
      for (const expected of [{ kind: 'enter' }, { kind: 'reject' }]) {
        let called = 0;
        const out = await handlers['agent/pre-step'](nestedEv, async () => { called += 1; return expected; });
        assert.equal(called, 1);
        assert.deepEqual(out, expected);
      }
      for (const expected of [{ kind: 'allow' }, { kind: 'ask' }, { kind: 'cancel' }, { kind: 'deny' }]) {
        let called = 0;
        const out = await handlers['tools/pre-execute'](
          { ...nestedEv, callId: `c-${expected.kind}`, name: 'read_file' },
          async () => { called += 1; return expected; },
        );
        assert.equal(called, 1);
        assert.deepEqual(out, expected);
      }

      // Observer throw does not block next(); downstream error propagates untouched
      const throwingEv = new Proxy({}, {
        get() {
          throw new Error('observer read boom');
        },
      });
      assert.deepEqual(await handlers['agent/pre-step'](throwingEv, async () => ({ kind: 'enter' })), { kind: 'enter' });
      await assert.rejects(
        () => handlers['tools/pre-execute']({ callId: 'c-err', name: 'bad' }, async () => { throw new Error('downstream boom'); }),
        /downstream boom/,
      );

      // Paired tools/pre-execute + tools/result shares real callId (no orphan hook_ start) and skips duplicate execute emit
      const realCallId = 'tc_real_001';
      await handlers['tools/pre-execute'](
        { ...nestedEv, callId: realCallId, name: 'orchestra_emit_event' },
        async () => ({ kind: 'allow' }),
      );
      const emitTool = registered.find((t) => t.name === 'orchestra_emit_event');
      const emitVal = await emitTool.execute({ kind: 'note', payload: { text: 'paired' } }, { callId: realCallId, ...nestedEv });
      assert.equal(emitVal.ok, true);
      handlers['tools/result']({ ...nestedEv, callId: realCallId }, { isError: true });

      const evFile = path.join(home, 'telemetry', 'events', 'dsh', `${nestedSid}.ndjson`);
      const events = fs.readFileSync(evFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      const starts = events.filter((e) => e.kind === 'tool.start' && e.id === realCallId);
      const ends = events.filter((e) => e.kind === 'tool.end' && e.id === realCallId);
      assert.equal(starts.length, 1, 'must not double-emit tool.start when trackedByHook');
      assert.equal(ends.length, 1, 'must emit single paired tool.end from tools/result');
      assert.equal(ends[0].ok, false, 'tools/result isError: true must record ok=false');
      assert.equal(events.some((e) => String(e.id || '').startsWith('hook_')), false, 'must use real callId, not hook_');

      // output.render returns ContentBlock[]
      const rendered = emitTool.output.render({}, emitVal);
      assert.ok(Array.isArray(rendered) && rendered[0]?.type === 'text' && typeof rendered[0].text === 'string');

      // Numeric bounds rejected at execute boundary
      const routeTool = registered.find((t) => t.name === 'orchestra_skill_route');
      assert.ok(routeTool);
      assert.equal(routeTool.parameters.top.minimum, undefined);
      await assert.rejects(() => routeTool.execute({ task: 'test', top: 0 }), RangeError);

      handlers.dispose?.();
    } finally {
      if (prevHome === undefined) delete process.env.ORCHESTRA_KIT_HOME;
      else process.env.ORCHESTRA_KIT_HOME = prevHome;
      if (prevNoOpen === undefined) delete process.env.ORCHESTRA_KIT_NO_AUTO_OPEN;
      else process.env.ORCHESTRA_KIT_NO_AUTO_OPEN = prevNoOpen;
      if (prevNoPanel === undefined) delete process.env.ORCHESTRA_KIT_NO_AUTO_PANEL;
      else process.env.ORCHESTRA_KIT_NO_AUTO_PANEL = prevNoPanel;
    }
  });

  test('installForHost supports --dry-run safely across all 4 targets', () => {
    const out = installForHost({ root: ROOT, host: 'all', dryRun: true, skipBuild: true });
    assert.equal(out.ok, true);
    assert.equal(out.results.length, 4);
    assert.deepEqual(out.results.map((r) => r.host), ['antigravity', 'codex', 'zcode', 'dsh']);
    assert.ok(out.results.every((r) => r.dryRun === true));
  });

  test('openBrowserUrl validates loopback URLs and ensureHostPanel verifies live SSE clients instead of openedAt', async () => {
    const { ensureHostPanel, openBrowserUrl, probeHealth } = await import('../scripts/panel.mjs');
    const openedUrls = [];
    assert.equal(openBrowserUrl('https://evil.example/?token=abc', { env: {}, opener: (u) => openedUrls.push(u) }).opened, false);
    assert.equal(openBrowserUrl('http://127.0.0.1:9999/?token=abc&x=1', { env: {}, opener: (u) => openedUrls.push(u) }).opened, false);
    assert.equal(openBrowserUrl('http://127.0.0.1:9999/?token=abc', { env: { ORCHESTRA_KIT_NO_AUTO_OPEN: '1' }, opener: (u) => openedUrls.push(u) }).opened, false);
    assert.equal(openedUrls.length, 0);

    const home = path.join(tmp, 'panel-open-home');
    const env = {
      ORCHESTRA_KIT_HOME: home,
      ORCHESTRA_KIT_NO_SCHEDULER: '1',
      CODEX_SESSIONS_DIR: path.join(tmp, 'no-codex-sessions'),
      SHARED_MEMORY_DIR: path.join(tmp, 'no-mem'),
    };
    const p1 = await ensureHostPanel({ hostScope: 'codex', env, reuse: false, autoOpen: true, opener: (u) => openedUrls.push(u) });
    try {
      assert.equal(p1.launchAttempted, true);
      assert.equal(p1.opened, false);
      assert.equal(p1.activeClients, 0);
      assert.equal(p1.displayVerified, false);
      assert.equal(p1.needsHostOpen, true);
      assert.equal(openedUrls.length, 1);

      // Silent reuse with no viewer still reports needsHostOpen: true
      const pSilent = await ensureHostPanel({ hostScope: 'codex', env, reuse: true, autoOpen: false, opener: (u) => openedUrls.push(u) });
      assert.equal(pSilent.reused, true);
      assert.equal(pSilent.launchAttempted, false);
      assert.equal(pSilent.activeClients, 0);
      assert.equal(pSilent.displayVerified, false);
      assert.equal(pSilent.needsHostOpen, true);
      assert.equal(openedUrls.length, 1);

      // Reuse with autoOpen: true and NO active SSE client retries opener (no openedAt suppression)
      const pRetry = await ensureHostPanel({ hostScope: 'codex', env, reuse: true, autoOpen: true, opener: (u) => openedUrls.push(u) });
      assert.equal(pRetry.reused, true);
      assert.equal(pRetry.launchAttempted, true);
      assert.equal(pRetry.opened, false);
      assert.equal(pRetry.displayVerified, false);
      assert.equal(pRetry.needsHostOpen, true);
      assert.equal(openedUrls.length, 2);

      // Attach a real SSE viewer -> displayVerified becomes true and suppresses opener
      const sseRes = await fetch(`${p1.origin}/api/stream?token=${encodeURIComponent(p1.token)}`);
      const reader = sseRes.body.getReader();
      await reader.read();

      const pLive = await ensureHostPanel({ hostScope: 'codex', env, reuse: true, autoOpen: true, opener: (u) => openedUrls.push(u) });
      assert.equal(pLive.reused, true);
      assert.equal(pLive.activeClients, 1);
      assert.equal(pLive.displayVerified, true);
      assert.equal(pLive.needsHostOpen, false);
      assert.equal(pLive.launchAttempted, false);
      assert.equal(pLive.opened, false);
      assert.equal(openedUrls.length, 2);

      // Close SSE viewer -> activeClients drops back to 0 and opener is allowed again
      await reader.cancel();
      for (let i = 0; i < 20; i += 1) {
        const h = await probeHealth(p1.port);
        if (Number(h?.activeClients || 0) === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const pAfterClose = await ensureHostPanel({ hostScope: 'codex', env, reuse: true, autoOpen: true, opener: (u) => openedUrls.push(u) });
      assert.equal(pAfterClose.reused, true);
      assert.equal(pAfterClose.activeClients, 0);
      assert.equal(pAfterClose.displayVerified, false);
      assert.equal(pAfterClose.needsHostOpen, true);
      assert.equal(pAfterClose.launchAttempted, true);
      assert.equal(openedUrls.length, 3);
    } finally {
      await p1.close();
    }

    // Concurrent Hook + MCP startup race must spawn & open only one panel
    const raceEnv = { ORCHESTRA_KIT_HOME: path.join(tmp, 'panel-race-home'), ORCHESTRA_KIT_NO_SCHEDULER: '1' };
    const raceOpened = [];
    const [r1, r2] = await Promise.all([
      ensureHostPanel({ hostScope: 'zcode', env: raceEnv, reuse: true, autoOpen: true, opener: (u) => raceOpened.push(u) }),
      ensureHostPanel({ hostScope: 'zcode', env: raceEnv, reuse: true, autoOpen: true, opener: (u) => raceOpened.push(u) }),
    ]);
    try {
      assert.equal(r1.port, r2.port);
      assert.equal(raceOpened.length, 1);
      assert.equal([r1.reused, r2.reused].filter((x) => x === false).length, 1);
    } finally {
      await r1.close();
      await r2.close();
    }

    // Version mismatch must NOT reuse stale panel server
    const verEnv = { ORCHESTRA_KIT_HOME: path.join(tmp, 'panel-ver-home'), ORCHESTRA_KIT_NO_SCHEDULER: '1' };
    const oldP = await ensureHostPanel({ hostScope: 'zcode', env: verEnv, reuse: false, version: '2.0.0-alpha.1' });
    let newP = null;
    try {
      newP = await ensureHostPanel({ hostScope: 'zcode', env: verEnv, reuse: true, version: '2.6.2' });
      assert.equal(newP.reused, false);
      assert.notEqual(newP.port, oldP.port);
      const hNew = await probeHealth(newP.port);
      assert.equal(hNew.version, '2.6.2');
    } finally {
      if (newP) await newP.close();
      await oldP.close();
    }
  });

  test('installZcode migrates cache, installed_plugins.json, and marketplace.json across version bumps', () => {
    const zcodeOut = path.join(tmp, 'builds', 'zcode-migrate', 'orchestra-kit');
    buildTarget({ root: ROOT, target: 'zcode', out: zcodeOut });
    const fakeZHome = path.join(tmp, 'fake-zcode-home');
    const oldCache = path.join(fakeZHome, 'cli', 'plugins', 'cache', 'orchestra-kit-local', 'orchestra-kit', '2.0.0-alpha.1');
    const mktRoot = path.join(fakeZHome, 'cli', 'plugins', 'marketplaces', 'orchestra-kit-local');
    const mktPlugin = path.join(mktRoot, 'plugins', 'orchestra-kit');
    fs.mkdirSync(oldCache, { recursive: true });
    fs.mkdirSync(mktPlugin, { recursive: true });
    const regPath = path.join(fakeZHome, 'cli', 'plugins', 'installed_plugins.json');
    fs.writeFileSync(regPath, JSON.stringify({
      version: 1,
      plugins: [{
        id: 'orchestra-kit@orchestra-kit-local',
        name: 'orchestra-kit',
        marketplace: 'orchestra-kit-local',
        version: '2.0.0-alpha.1',
        installPath: oldCache,
      }],
    }, null, 2));
    const mktJsonPath = path.join(mktRoot, 'marketplace.json');
    fs.writeFileSync(mktJsonPath, JSON.stringify({
      name: 'orchestra-kit-local',
      plugins: [{ name: 'orchestra-kit', version: '2.0.0-alpha.1', source: 'plugins/orchestra-kit' }],
    }, null, 2));

    const env = { ZCODE_HOME: fakeZHome, ORCHESTRA_KIT_HOME: path.join(tmp, 'fake-kit-home') };
    const res = installZcode(zcodeOut, { env, root: ROOT });
    const expectedCache = path.join(fakeZHome, 'cli', 'plugins', 'cache', 'orchestra-kit-local', 'orchestra-kit', '2.6.2');
    assert.ok(res.syncedCaches.includes(expectedCache));
    assert.ok(fs.existsSync(path.join(expectedCache, '.zcode-plugin', 'plugin.json')));
    const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    assert.equal(reg.plugins[0].version, '2.6.2');
    assert.equal(reg.plugins[0].installPath, expectedCache);
    const mkt = JSON.parse(fs.readFileSync(mktJsonPath, 'utf8'));
    assert.equal(mkt.plugins[0].version, '2.6.2');
    const cacheMcp = fs.readFileSync(path.join(expectedCache, '.mcp.json'), 'utf8');
    assert.ok(!cacheMcp.includes('${CLAUDE_PLUGIN_ROOT}'));
    assert.ok(cacheMcp.includes(expectedCache.replace(/\\/g, '/')));
    assert.equal(fs.existsSync(oldCache), false, 'expected old 2.0.0-alpha.1 Zcode cache to be pruned');
    assert.ok(res.prunedVersions.includes('2.0.0-alpha.1'));
  });

  test('installCodex updates local personal marketplace source and prunes old cache version', () => {
    const codexOut = path.join(tmp, 'builds', 'codex-mkt-sync', 'orchestra-kit');
    buildTarget({ root: ROOT, target: 'codex', out: codexOut });
    const fakeHome = path.join(tmp, 'fake-codex-home');
    const fakeCodexHome = path.join(fakeHome, '.codex');
    const oldCache = path.join(fakeCodexHome, 'plugins', 'cache', 'personal', 'orchestra-kit', '2.0.0-alpha.1');
    const mktDir = path.join(fakeHome, '.agents', 'plugins');
    const localSrc = path.join(fakeHome, 'plugins', 'orchestra-kit');
    fs.mkdirSync(oldCache, { recursive: true });
    fs.mkdirSync(mktDir, { recursive: true });
    fs.mkdirSync(localSrc, { recursive: true });
    fs.writeFileSync(path.join(localSrc, 'plugin.json'), JSON.stringify({ name: 'orchestra-kit', version: '2.0.0-alpha.1' }));
    fs.writeFileSync(path.join(mktDir, 'marketplace.json'), JSON.stringify({
      name: 'personal',
      plugins: [{ name: 'orchestra-kit', source: { source: 'local', path: './plugins/orchestra-kit' } }],
    }, null, 2));

    const env = { HOME: fakeHome, USERPROFILE: fakeHome, CODEX_HOME: fakeCodexHome, ORCHESTRA_KIT_HOME: path.join(tmp, 'fake-codex-kit-home') };
    const res = installCodex(codexOut, { env, skipMcp: true, root: ROOT });
    const newCache = path.join(fakeCodexHome, 'plugins', 'cache', 'personal', 'orchestra-kit', '2.6.2');
    assert.ok(fs.existsSync(path.join(newCache, 'lib', 'mcp', 'server.mjs')));
    assert.equal(fs.existsSync(oldCache), false);
    assert.ok(res.prunedVersions.includes('2.0.0-alpha.1'));
    assert.ok(res.syncedSources.includes(localSrc));
    assert.equal(JSON.parse(fs.readFileSync(path.join(localSrc, 'plugin.json'), 'utf8')).version, '2.6.2');
  });

  test('ensureHostPanel keeps stable port/token across restarts, falls back on EADDRINUSE, and guards lock ownership', async () => {
    const net = await import('node:net');
    const { ensureHostPanel, preferredHostPort } = await import('../scripts/panel.mjs');
    const { readHubLock, writeHubLock } = await import('../lib/dispatch-hub/store.mjs');
    const env = { ORCHESTRA_KIT_HOME: path.join(tmp, 'panel-stable-home'), ORCHESTRA_KIT_NO_SCHEDULER: '1' };

    let p1 = await ensureHostPanel({ hostScope: 'qa-stable-host', env, reuse: true });
    let p2 = null;
    try {
      assert.equal(p1.reused, false);
      assert.equal(p1.port, preferredHostPort('qa-stable-host'));
      const firstPort = p1.port;
      const firstToken = p1.token;
      const firstUrl = p1.url;
      await p1.close();
      p1 = null;

      p2 = await ensureHostPanel({ hostScope: 'qa-stable-host', env, reuse: true });
      assert.equal(p2.reused, false);
      assert.equal(p2.port, firstPort);
      assert.equal(p2.token, firstToken);
      assert.equal(p2.url, firstUrl);

      // Simulate a newer PID owning the lock; p2.close() must NOT remove it
      const origLock = readHubLock(env, 'qa-stable-host');
      writeHubLock(env, 'qa-stable-host', { ...origLock, pid: process.pid + 99999 });
      await p2.close();
      assert.equal(readHubLock(env, 'qa-stable-host')?.pid, process.pid + 99999);
      p2 = null;
    } finally {
      if (p1) await p1.close();
      if (p2) await p2.close();
    }

    // EADDRINUSE fallback to ephemeral port when preferred port is occupied
    const blocker = net.createServer();
    await new Promise((res, rej) => {
      blocker.once('error', rej);
      blocker.listen(preferredHostPort('qa-fallback-host'), '127.0.0.1', res);
    });
    const fbEnv = { ORCHESTRA_KIT_HOME: path.join(tmp, 'panel-fallback-home'), ORCHESTRA_KIT_NO_SCHEDULER: '1' };
    let fbPanel = null;
    try {
      fbPanel = await ensureHostPanel({ hostScope: 'qa-fallback-host', env: fbEnv, reuse: true });
      assert.ok(fbPanel.port > 0);
      assert.notEqual(fbPanel.port, preferredHostPort('qa-fallback-host'));
    } finally {
      if (fbPanel) await fbPanel.close();
      await new Promise((res) => blocker.close(res));
    }
  });
});
