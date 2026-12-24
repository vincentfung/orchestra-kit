import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildTarget, defaultTargetOut, resolveTargets } from '../targets/index.mjs';
import { verifyTargetBundle } from '../scripts/check-bundle.mjs';
import { installForHost, packDshTarball } from '../scripts/install.mjs';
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
      assert.equal(registered.length, 6);
      assert.ok(registered.some((t) => t.name === 'orchestra_panel_url'));
      assert.ok(registered.some((t) => t.name === 'orchestra_board'));

      const emitTool = registered.find((t) => t.name === 'orchestra_emit_event');
      const res = await emitTool.execute({ kind: 'note', session: 'dsh-mock-1', payload: { text: 'hello dsh' } });
      assert.equal(res.ok, true);
      assert.ok(fs.existsSync(path.join(tmp, 'dsh-home', 'telemetry', 'events', 'dsh', 'dsh-mock-1.ndjson')));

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
    const env = { ORCHESTRA_KIT_HOME: home, ORCHESTRA_KIT_NO_SCHEDULER: '1' };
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
  });
});
