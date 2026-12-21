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
    assert.deepEqual(codexMcp.mcpServers['orchestra-kit'].args, ['./lib/mcp/server.mjs', '--host', 'codex']);

    // Spot-check Zcode target files
    const zcodeOut = path.join(tmp, 'builds', 'zcode', 'orchestra-kit');
    const zManifest = JSON.parse(fs.readFileSync(path.join(zcodeOut, '.zcode-plugin', 'plugin.json'), 'utf8'));
    assert.equal(zManifest.name, 'orchestra-kit');
    assert.equal(zManifest.skills, 'skills');
    const zReviewer = fs.readFileSync(path.join(zcodeOut, 'agents', 'team-reviewer.md'), 'utf8');
    assert.match(zReviewer, /tools:\s*\[Read,\s*Grep,\s*Glob,\s*Bash\]/);
    assert.match(zReviewer, /readonly:\s*true/);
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

    const registered = [];
    const handlers = {};
    const mockCtx = {
      tools: { register: (tool) => { registered.push(tool); return () => {}; } },
      on: (ev, fn) => { handlers[ev] = fn; },
    };

    const prevHome = process.env.ORCHESTRA_KIT_HOME;
    process.env.ORCHESTRA_KIT_HOME = path.join(tmp, 'dsh-home');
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
    }
  });

  test('installForHost supports --dry-run safely across all 4 targets', () => {
    const out = installForHost({ root: ROOT, host: 'all', dryRun: true, skipBuild: true });
    assert.equal(out.ok, true);
    assert.equal(out.results.length, 4);
    assert.deepEqual(out.results.map((r) => r.host), ['antigravity', 'codex', 'zcode', 'dsh']);
    assert.ok(out.results.every((r) => r.dryRun === true));
  });
});
