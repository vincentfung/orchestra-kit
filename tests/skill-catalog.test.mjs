import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';
import {
  discoverSkillRoots,
  scanSkills,
  ensureCatalog,
  splitSubtasks,
  routeQuery,
  parseRoutingTableMarkdown,
  main as catalogMain,
} from '../skills/skill-dispatcher/scripts/skill-catalog.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('skill-catalog-test-');
});

after(() => removeDir(tmp));

function writeSkill(baseDir, name, desc, bodyExtra = '') {
  const dir = path.join(baseDir, name);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), [
    '---',
    `name: ${name}`,
    `description: ${desc}`,
    '---',
    '',
    `# ${name}`,
    bodyExtra,
  ].join('\n'), 'utf8');
  return dir;
}

describe('skill-catalog: host-adaptive discovery & routing', () => {
  test('discovers workspace, plugin, user, shared, companion-host, and opt-in extra roots with priority deduplication', () => {
    const home = path.join(tmp, 'home1');
    const repo = path.join(tmp, 'repo1');
    const extra = path.join(tmp, 'extra1');
    const state = path.join(tmp, 'state1');

    writeSkill(path.join(repo, '.agents', 'skills'), 'pm-prd-writer', 'Write product requirement documents (PRD). Use when writing PRD specs.');
    writeSkill(path.join(home, '.gemini', 'config', 'plugins', 'demo', 'skills'), 'plugin-skill', 'From plugin.');
    writeSkill(path.join(home, '.gemini', 'config', 'skills'), 'pm-prd-writer', 'Lower-priority duplicate PRD skill.');
    writeSkill(path.join(home, '.workbuddy', 'skills'), 'mck-ppt-design', 'Create executive consulting PPT decks. Use when creating PPT presentations.');
    writeSkill(extra, 'custom-lab', 'Needs CUSTOM_LAB_API_KEY for lab queries.');

    const env = { HOME: home, ORCHESTRA_KIT_HOME: state, SKILL_CATALOG_EXTRA_DIRS: extra };
    const roots = discoverSkillRoots({ root: repo, env });
    assert.ok(roots.some((r) => r.sourceTier === 'workspace' && r.availability === 'active'));
    assert.ok(roots.some((r) => r.sourceTier === 'workbuddy-user' && r.availability === 'host-available'));
    assert.ok(roots.some((r) => r.sourceTier === 'extra-root' && r.availability === 'extra-available'));

    const catalog = scanSkills({ root: repo, env });
    const byName = Object.fromEntries(catalog.skills.map((s) => [s.name, s]));
    assert.equal(byName['pm-prd-writer'].sourceTier, 'workspace', 'workspace priority beats user global');
    assert.equal(byName['pm-prd-writer'].availability, 'active');
    assert.equal(byName['plugin-skill'].availability, 'active');
    assert.equal(byName['mck-ppt-design'].availability, 'host-available');
    assert.equal(byName['custom-lab'].availability, 'extra-available');
    assert.deepEqual(byName['custom-lab'].requiredEnvKeys, ['CUSTOM_LAB_API_KEY']);
    assert.deepEqual(byName['custom-lab'].missingKeys, ['CUSTOM_LAB_API_KEY']);

    // ensure caches and refreshes on new skill addition
    const first = ensureCatalog({ root: repo, env });
    assert.equal(first.cacheHit, false);
    const second = ensureCatalog({ root: repo, env });
    assert.equal(second.cacheHit, true);

    writeSkill(path.join(home, '.agents', 'skills'), 'code-auditor', 'Audit TypeScript codebases for bugs.');
    const third = ensureCatalog({ root: repo, env });
    assert.equal(third.cacheHit, false);
    assert.ok(third.skills.some((s) => s.name === 'code-auditor'));
  });

  test('deduplicates symlinks / directory junctions pointing to the same real target', (t) => {
    const home = path.join(tmp, 'home-sym');
    const repo = path.join(tmp, 'repo-sym');
    const hub = path.join(tmp, 'hub-sym');
    const state = path.join(tmp, 'state-sym');
    fs.mkdirSync(path.join(home, '.agents', 'skills'), { recursive: true });
    fs.mkdirSync(repo, { recursive: true });

    const realSkill = writeSkill(hub, 'shared-tool', 'Shared skill linked across dirs.');
    const linkPath = path.join(home, '.agents', 'skills', 'shared-tool');
    try {
      fs.symlinkSync(realSkill, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    } catch (err) {
      if (err?.code === 'EPERM' || err?.code === 'EACCES') {
        t.skip(`symlink/junction creation blocked in restricted sandbox (${err.code})`);
        return;
      }
      throw err;
    }

    const env = { HOME: home, ORCHESTRA_KIT_HOME: state, SKILL_CATALOG_EXTRA_DIRS: hub };
    const catalog = scanSkills({ root: repo, env });
    const matches = catalog.skills.filter((s) => s.name === 'shared-tool');
    assert.equal(matches.length, 1);
    assert.equal(matches[0].availability, 'active');
    assert.ok(matches[0].sources.includes('agents-shared'));
    assert.ok(matches[0].sources.includes('extra-root'));
  });

  test('splits multi-deliverable queries, gates frequent bonus on-topic, penalizes missing keys, and imports routing rules', () => {
    const home = path.join(tmp, 'home-route');
    const repo = path.join(tmp, 'repo-route');
    const state = path.join(tmp, 'state-route');
    fs.mkdirSync(repo, { recursive: true });

    writeSkill(path.join(home, '.gemini', 'config', 'skills'), 'pm-prd-writer', 'Write product requirement documents. Trigger: PRD, requirement spec.');
    writeSkill(path.join(home, '.gemini', 'config', 'skills'), 'mck-ppt-design', 'Build consulting slides and PPT decks. Trigger: PPT, slide deck.');
    writeSkill(path.join(home, '.gemini', 'config', 'skills'), 'paid-image-gen', 'Generate images. Requires PAID_IMAGE_API_KEY.', 'Needs PAID_IMAGE_API_KEY.');
    writeSkill(path.join(home, '.gemini', 'config', 'skills'), 'local-svg-gen', 'Generate images and diagrams cleanly offline. Trigger: generate images.');

    const parts = splitSubtasks('Write a PRD and then build a PPT deck');
    assert.equal(parts.length, 2);

    const env = { HOME: home, ORCHESTRA_KIT_HOME: state };
    const catalog = ensureCatalog({ root: repo, env });

    const overrides = parseRoutingTableMarkdown([
      '| ID | Skill | Category | Keywords | Capability | Restrictions | TargetBot | Keys | Market | Frequent |',
      '|---|---|---|---|---|---|---|---|---|---|',
      '| S24 | pm-prd-writer | product | PRD, requirement spec | Write PRD | none | TBD | none | | \u662f |',
      '| S61 | mck-ppt-design | visual-design | PPT, slide deck | Build PPT | none | TBD | none | | \u662f |',
    ].join('\n'));
    assert.equal(overrides.entries['pm-prd-writer'].frequent, true);

    const routed = routeQuery({ query: 'Write a PRD and then build a PPT deck', catalog, overrides, top: 3 });
    assert.equal(routed.subtasks.length, 2);
    assert.equal(routed.subtasks[0].primary.name, 'pm-prd-writer');
    assert.equal(routed.subtasks[1].primary.name, 'mck-ppt-design');

    // Missing key skill ranks behind keyless alternative
    const imgRouted = routeQuery({ query: 'generate images', catalog, overrides: null, top: 3 });
    assert.equal(imgRouted.subtasks[0].primary.name, 'local-svg-gen');

    // Off-topic check: frequent PRD skill must NOT appear for image query
    assert.ok(!imgRouted.subtasks[0].candidates.some((c) => c.name === 'pm-prd-writer'));

    // CLI config-roots & import-rules smoke test
    const rulesFile = path.join(tmp, 'rules.md');
    fs.writeFileSync(rulesFile, '| S24 | pm-prd-writer | product | PRD | Write PRD | none | TBD | none | | yes |\n', 'utf8');
    assert.equal(catalogMain(['import-rules', '--from', rulesFile, '--json'], env), 0);
    assert.equal(catalogMain(['config-roots', '--add', tmp, '--json'], env), 0);
  });

  test('isolates plugin skill resolution and catalog cache files per host scope', () => {
    const home = path.join(tmp, 'home-host-iso');
    const repo = path.join(tmp, 'repo-host-iso');
    const state = path.join(tmp, 'state-host-iso');
    fs.mkdirSync(repo, { recursive: true });

    writeSkill(path.join(home, '.gemini', 'config', 'plugins', 'orchestra-kit', 'skills'), 'orchestra-kit', 'Antigravity plugin copy. Trigger: orchestra.');
    writeSkill(path.join(home, '.zcode', 'plugin-workspace', 'orchestra-kit', 'skills'), 'orchestra-kit', 'ZCode plugin copy. Trigger: orchestra.');
    writeSkill(path.join(home, '.gemini', 'config', 'skills'), 'agy-only-tool', 'Only installed in Antigravity user dir. Trigger: agyonly.');

    const zEnv = { HOME: home, ORCHESTRA_KIT_HOME: state, ORCHESTRA_KIT_HOST_SCOPE: 'zcode' };
    const zCat = ensureCatalog({ root: repo, env: zEnv });
    assert.ok(zCat.catalogFile.endsWith('skill-catalog.zcode.json'), `expected scoped file, got ${zCat.catalogFile}`);
    const zByName = Object.fromEntries(zCat.skills.map((s) => [s.name, s]));
    assert.match(zByName['orchestra-kit'].skillMdPath.replace(/\\/g, '/'), /\.zcode\/plugin-workspace\/orchestra-kit\/skills\/orchestra-kit\/SKILL\.md$/);
    assert.equal(zByName['orchestra-kit'].availability, 'active');
    assert.equal(zByName['agy-only-tool'].availability, 'host-available');

    const aEnv = { HOME: home, ORCHESTRA_KIT_HOME: state, ORCHESTRA_KIT_HOST_SCOPE: 'antigravity' };
    const aCat = ensureCatalog({ root: repo, env: aEnv });
    assert.ok(aCat.catalogFile.endsWith('skill-catalog.antigravity.json'), `expected scoped file, got ${aCat.catalogFile}`);
    const aByName = Object.fromEntries(aCat.skills.map((s) => [s.name, s]));
    assert.match(aByName['orchestra-kit'].skillMdPath.replace(/\\/g, '/'), /\.gemini\/config\/plugins\/orchestra-kit\/skills\/orchestra-kit\/SKILL\.md$/);
    assert.equal(aByName['orchestra-kit'].availability, 'active');
    assert.equal(aByName['agy-only-tool'].availability, 'active');

    // Both scoped cache files coexist without clobbering each other
    assert.ok(fs.existsSync(path.join(state, 'skill-catalog.zcode.json')));
    assert.ok(fs.existsSync(path.join(state, 'skill-catalog.antigravity.json')));
  });
});
