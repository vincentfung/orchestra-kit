import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  DEFAULT_SYNC_REPO,
  PROMOTED_HASHES_FILE,
  bootstrapCloudMemory,
  getSyncStatus,
  hashMemoryContent,
  listConflictFiles,
  loadPromotedHashes,
  normalizeRemoteUrl,
  recordPromotedHash,
  setupSync,
  syncNow,
  syncPull,
  syncPush,
  verifyPrivateRemote,
} from '../skills/team-memory/scripts/memory-sync.mjs';
import { initMemoryStore, proposeMemory, saveMemory } from '../skills/team-memory/scripts/team-memory.mjs';
import { runAutoPromote } from '../skills/team-memory/scripts/auto-promote.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('mem-sync-test-');
});

after(() => removeDir(tmp));

function initBareRemote(name) {
  const bareDir = path.join(tmp, 'remotes', `${name}.git`);
  fs.mkdirSync(bareDir, { recursive: true });
  const init = spawnSync('git', ['init', '--bare', '-b', 'main'], { cwd: bareDir, encoding: 'utf8', windowsHide: true });
  if (init.status !== 0) {
    spawnSync('git', ['init', '--bare'], { cwd: bareDir, encoding: 'utf8', windowsHide: true });
    spawnSync('git', ['symbolic-ref', 'HEAD', 'refs/heads/main'], { cwd: bareDir, encoding: 'utf8', windowsHide: true });
  }
  return bareDir;
}

function makeDeviceEnv(name, deviceId) {
  const stateDir = path.join(tmp, 'state', name);
  const storeDir = path.join(tmp, 'stores', name);
  fs.mkdirSync(stateDir, { recursive: true });
  fs.mkdirSync(storeDir, { recursive: true });
  return {
    stateDir,
    storeDir,
    env: {
      ORCHESTRA_KIT_HOME: stateDir,
      SHARED_MEMORY_DIR: storeDir,
      ORCHESTRA_KIT_DEVICE_ID: deviceId,
      ORCHESTRA_KIT_NO_MEMORY_SYNC: '1',
    },
  };
}

describe('UniversalMemory-OrchestraKitCreated multi-directional sync engine', () => {
  test('enforces private repo guard and supports safe local-only fallback', () => {
    const dev = makeDeviceEnv('privacy', 'win-priv-01');
    const rejected = verifyPrivateRemote('https://github.com/example/UniversalMemory-OrchestraKitCreated.git', {
      env: dev.env,
      checkRunner: () => ({ isPrivate: false }),
    });
    assert.equal(rejected.ok, false);
    assert.equal(rejected.reason, 'public-repo-rejected');

    const badSetup = setupSync({
      storeDir: dev.storeDir,
      env: dev.env,
      remoteUrl: 'https://github.com/example/UniversalMemory-OrchestraKitCreated.git',
      privacyChecker: () => ({ isPrivate: false }),
    });
    assert.equal(badSetup.ok, false);
    assert.equal(badSetup.reason, 'public-repo-rejected');

    const localSetup = setupSync({
      storeDir: dev.storeDir,
      env: dev.env,
      localOnly: true,
      repoName: DEFAULT_SYNC_REPO,
    });
    assert.equal(localSetup.ok, true);
    assert.equal(localSetup.mode, 'local-only');
    assert.equal(localSetup.status.repoName, 'UniversalMemory-OrchestraKitCreated');
    assert.equal(localSetup.status.deviceId, 'win-priv-01');
  });

  test('syncs device-sharded inbox concurrently with zero conflicts and auto-rebuilds MEMORY.md', () => {
    const bare = initBareRemote('sharded');
    const devA = makeDeviceEnv('dev-a', 'win-desk-aaaa');
    const devB = makeDeviceEnv('dev-b', 'mac-book-bbbb');

    // Seed devA and push initial repo
    assert.equal(setupSync({ storeDir: devA.storeDir, env: devA.env, remoteUrl: bare, syncRole: 'primary' }).ok, true);
    initMemoryStore(devA.storeDir);
    saveMemory(devA.storeDir, {
      type: 'user',
      slug: 'pref-a',
      title: 'Pref A',
      description: 'From device A',
      body: 'Use dark mode by default.',
    });
    const propA = proposeMemory(devA.storeDir, { agent: 'codex', role: 'director', task: 't1', note: 'note from A', env: devA.env });
    assert.match(path.basename(propA.file), /^codex-win-desk-aaaa-notes\.md$/);
    assert.equal(syncPush({ storeDir: devA.storeDir, env: devA.env }).ok, true);

    // Bootstrap devB (cloud/replica style shallow clone)
    const bootB = bootstrapCloudMemory({ storeDir: devB.storeDir, env: devB.env, remoteUrl: bare, syncRole: 'replica' });
    assert.equal(bootB.ok, true);
    assert.equal(bootB.cloned, true);
    assert.equal(bootB.status.syncRole, 'replica');
    assert.ok(fs.existsSync(path.join(devB.storeDir, 'user', 'user_pref-a.md')));

    // Both devices concurrently add different inbox shards & different curated records (touching MEMORY.md)
    proposeMemory(devA.storeDir, { agent: 'codex', role: 'worker', task: 't2', note: 'second note A', env: devA.env });
    saveMemory(devA.storeDir, {
      type: 'project',
      slug: 'proj-a',
      title: 'Project A',
      description: 'Added by A',
      body: 'Body A',
    });
    assert.equal(syncPush({ storeDir: devA.storeDir, env: devA.env }).ok, true);

    proposeMemory(devB.storeDir, { agent: 'dsh', role: 'worker', task: 't3', note: 'note from B', env: devB.env });
    saveMemory(devB.storeDir, {
      type: 'feedback',
      slug: 'fb-b',
      title: 'Feedback B',
      description: 'Added by B',
      body: 'Body B',
    });
    const syncB = syncNow({ storeDir: devB.storeDir, env: devB.env });
    assert.equal(syncB.ok, true);
    assert.equal(syncB.status.conflicts.length, 0);

    // Pull on devA -> both shards and BOTH curated entries exist in rebuilt MEMORY.md
    assert.equal(syncPull({ storeDir: devA.storeDir, env: devA.env }).ok, true);
    const indexA = fs.readFileSync(path.join(devA.storeDir, 'MEMORY.md'), 'utf8');
    assert.match(indexA, /Project A/);
    assert.match(indexA, /Feedback B/);
    assert.match(indexA, /Pref A/);
    assert.equal(listConflictFiles(devA.storeDir).length, 0);
  });

  test('safely forks curated same-file conflicts instead of losing data or stalling sync', () => {
    const bare = initBareRemote('conflict');
    const devA = makeDeviceEnv('cf-a', 'win-cfa-1111');
    const devB = makeDeviceEnv('cf-b', 'lnx-cfb-2222');

    assert.equal(setupSync({ storeDir: devA.storeDir, env: devA.env, remoteUrl: bare, syncRole: 'primary' }).ok, true);
    saveMemory(devA.storeDir, {
      type: 'project',
      slug: 'shared-doc',
      title: 'Shared Doc',
      description: 'Initial',
      body: 'Initial content',
    });
    assert.equal(syncPush({ storeDir: devA.storeDir, env: devA.env }).ok, true);

    assert.equal(bootstrapCloudMemory({ storeDir: devB.storeDir, env: devB.env, remoteUrl: bare, syncRole: 'replica' }).ok, true);

    // Both edit same curated file differently
    saveMemory(devA.storeDir, {
      type: 'project',
      slug: 'shared-doc',
      title: 'Shared Doc',
      description: 'A edit',
      body: 'Version from A',
    });
    assert.equal(syncPush({ storeDir: devA.storeDir, env: devA.env }).ok, true);

    saveMemory(devB.storeDir, {
      type: 'project',
      slug: 'shared-doc',
      title: 'Shared Doc',
      description: 'B edit',
      body: 'Version from B',
    });

    const resB = syncNow({ storeDir: devB.storeDir, env: devB.env });
    assert.equal(resB.ok, true);
    assert.ok(resB.forks.length >= 1, 'expected safe conflict fork file');
    const conflicts = listConflictFiles(devB.storeDir);
    assert.ok(conflicts.length >= 1);
    assert.equal(resB.status.lastStatus, 'conflict');

    const forkBody = fs.readFileSync(path.join(devB.storeDir, conflicts[0]), 'utf8');
    const liveBody = fs.readFileSync(path.join(devB.storeDir, 'project', 'project_shared-doc.md'), 'utf8');
    assert.ok(forkBody.includes('Version from A') || liveBody.includes('Version from A'));
    assert.ok(forkBody.includes('Version from B') || liveBody.includes('Version from B'));
  });

  test('blocks push when a secret pattern is present in staged memory files', () => {
    const bare = initBareRemote('secret');
    const dev = makeDeviceEnv('sec', 'win-sec-3333');
    assert.equal(setupSync({ storeDir: dev.storeDir, env: dev.env, remoteUrl: bare, syncRole: 'primary' }).ok, true);
    const leaked = 'sk-' + '9'.repeat(28);
    fs.mkdirSync(path.join(dev.storeDir, 'project'), { recursive: true });
    fs.writeFileSync(path.join(dev.storeDir, 'project', 'project_oops.md'), `token: ${leaked}\n`, 'utf8');

    const pushRes = syncPush({ storeDir: dev.storeDir, env: dev.env });
    assert.equal(pushRes.ok, false);
    assert.equal(pushRes.blocked, 'secret');
    assert.equal(pushRes.status.lastStatus, 'blocked-secret');
    assert.ok(pushRes.files.includes('project/project_oops.md'));
  });

  test('skips auto-promote on replica role and deduplicates via promoted hashes file', async () => {
    const bare = initBareRemote('replica');
    const dev = makeDeviceEnv('rep', 'cld-rep-4444');
    assert.equal(setupSync({ storeDir: dev.storeDir, env: dev.env, remoteUrl: bare, syncRole: 'replica' }).ok, true);
    proposeMemory(dev.storeDir, { agent: 'codex', role: 'director', task: 't9', note: 'candidate note', env: dev.env });

    const skipped = await runAutoPromote({
      storeDir: dev.storeDir,
      stateDir: dev.stateDir,
      trigger: 'schedule',
      env: dev.env,
    });
    assert.equal(skipped.ok, true);
    assert.equal(skipped.skipped, 'replica-role');

    const h = hashMemoryContent('candidate title\ncandidate preview');
    recordPromotedHash(dev.storeDir, h);
    assert.ok(fs.existsSync(path.join(dev.storeDir, PROMOTED_HASHES_FILE)));
    assert.ok(loadPromotedHashes(dev.storeDir).has(h));
    assert.equal(getSyncStatus({ storeDir: dev.storeDir, env: dev.env }).syncRole, 'replica');
  });

  test('bootstrapCloudMemory handles empty remote repos and pre-existing non-empty store dirs cleanly', () => {
    // (a) brand-new empty bare remote repo (no commits yet)
    const emptyBare = initBareRemote('boot-empty');
    const cloudEmpty = makeDeviceEnv('boot-empty', 'cld-emp-5555');
    const emptyRes = bootstrapCloudMemory({ storeDir: cloudEmpty.storeDir, env: cloudEmpty.env, remoteUrl: emptyBare, syncRole: 'replica' });
    assert.equal(emptyRes.ok, true);
    assert.equal(emptyRes.mode, 'github');
    assert.equal(emptyRes.status.syncRole, 'replica');
    assert.ok(fs.existsSync(path.join(cloudEmpty.storeDir, '.git')));

    // (b) populated bare remote + pre-existing non-empty storeDir without .git
    const popBare = initBareRemote('boot-pop');
    const seed = makeDeviceEnv('boot-seed', 'win-sed-6666');
    assert.equal(setupSync({ storeDir: seed.storeDir, env: seed.env, remoteUrl: popBare, syncRole: 'primary' }).ok, true);
    saveMemory(seed.storeDir, { type: 'project', slug: 'cloud-shared', title: 'Cloud Shared', description: 'seed', body: 'Hello cloud' });
    assert.equal(syncPush({ storeDir: seed.storeDir, env: seed.env }).ok, true);

    const cloudExisting = makeDeviceEnv('boot-exist', 'cld-ext-7777');
    initMemoryStore(cloudExisting.storeDir);
    const adoptRes = bootstrapCloudMemory({ storeDir: cloudExisting.storeDir, env: cloudExisting.env, remoteUrl: popBare, syncRole: 'replica' });
    assert.equal(adoptRes.ok, true);
    assert.equal(adoptRes.adoptedExisting, true);
    assert.ok(fs.existsSync(path.join(cloudExisting.storeDir, 'project', 'project_cloud-shared.md')));
  });

  test('normalizeRemoteUrl appends .git, verifyPrivateRemote supports git-probe fallback, and failed setupSync preserves existing binding', () => {
    assert.equal(
      normalizeRemoteUrl('https://github.com/octocat/UniversalMemory-OrchestraKitCreated/'),
      'https://github.com/octocat/UniversalMemory-OrchestraKitCreated.git',
    );
    assert.equal(
      normalizeRemoteUrl('https://user:secret@github.com/octocat/UniversalMemory-OrchestraKitCreated'),
      'https://github.com/octocat/UniversalMemory-OrchestraKitCreated.git',
    );

    // git-probe rejects publicly readable repo
    const pubProbe = verifyPrivateRemote('https://github.com/octocat/public-mem', {
      gitProbe: () => ({ anonOk: true, authOk: true }),
    });
    assert.equal(pubProbe.ok, false);
    assert.equal(pubProbe.reason, 'public-repo-rejected');

    // git-probe accepts repo blocked anonymously but reachable with auth
    const privProbe = verifyPrivateRemote('https://github.com/octocat/private-mem', {
      gitProbe: () => ({ anonOk: false, authOk: true }),
    });
    assert.equal(privProbe.ok, true);
    assert.equal(privProbe.isPrivate, true);
    assert.equal(privProbe.via, 'git-probe');

    // git-probe reports unreachable when neither succeeds
    const deadProbe = verifyPrivateRemote('https://github.com/octocat/missing-mem', {
      gitProbe: () => ({ anonOk: false, authOk: false, error: 'repository not found' }),
    });
    assert.equal(deadProbe.ok, false);
    assert.equal(deadProbe.reason, 'remote-unreachable');
    assert.match(deadProbe.error, /repository not found/);

    // Failed createPrivate when gh is unavailable MUST preserve existing github binding
    const bare = initBareRemote('preserve-bind');
    const dev = makeDeviceEnv('preserve', 'win-pres-8888');
    const bound = setupSync({ storeDir: dev.storeDir, env: dev.env, remoteUrl: bare, syncRole: 'primary' });
    assert.equal(bound.ok, true);
    assert.equal(bound.mode, 'github');

    const failedCreate = setupSync({
      storeDir: dev.storeDir,
      env: dev.env,
      createPrivate: true,
      ghCheck: () => false,
    });
    assert.equal(failedCreate.ok, false);
    assert.equal(failedCreate.reason, 'gh-unavailable');
    assert.equal(failedCreate.status.mode, 'github');
    assert.equal(failedCreate.status.remoteUrl, bare);
  });

  test('syncPush skips redundant push when up to date and syncNow propagates push block error', () => {
    const bare = initBareRemote('noop-push');
    const dev = makeDeviceEnv('noop', 'win-noop-9999');
    assert.equal(setupSync({ storeDir: dev.storeDir, env: dev.env, remoteUrl: bare, syncRole: 'primary' }).ok, true);
    saveMemory(dev.storeDir, { type: 'project', slug: 'clean', title: 'Clean', description: 'seed', body: 'Hello' });
    const firstPush = syncPush({ storeDir: dev.storeDir, env: dev.env });
    assert.equal(firstPush.ok, true);
    assert.equal(firstPush.pushed, true);

    // Second push with no new commits skips remote push fast path
    const noopPush = syncPush({ storeDir: dev.storeDir, env: dev.env });
    assert.equal(noopPush.ok, true);
    assert.equal(noopPush.pushed, false);
    assert.equal(noopPush.upToDate, true);

    // Secret block during syncNow propagates error & blocked to top-level and writes redacted BUG memory
    const leaked = 'sk-' + '7'.repeat(28);
    fs.writeFileSync(path.join(dev.storeDir, 'project', 'project_leak.md'), `key: ${leaked}\n`, 'utf8');
    const blockedSync = syncNow({ storeDir: dev.storeDir, env: dev.env });
    assert.equal(blockedSync.ok, false);
    assert.equal(blockedSync.blocked, 'secret');
    assert.ok(blockedSync.error);
    assert.equal(blockedSync.qc?.verdict, 'FAIL');
    assert.ok(blockedSync.qc.failedChecks.includes('secret_guard'));
    assert.equal(blockedSync.qc.bugRecord?.recorded, true);
    const bugText = fs.readFileSync(blockedSync.qc.bugRecord.file, 'utf8');
    assert.match(bugText, /\[BUG\]\[memory-sync\]/);
    assert.equal(bugText.includes(leaked), false, 'BUG memory must never leak secret value');

    // Repeating same failure within cooldown deduplicates BUG entry
    const blockedRepeat = syncNow({ storeDir: dev.storeDir, env: dev.env });
    assert.equal(blockedRepeat.qc?.verdict, 'FAIL');
    assert.equal(blockedRepeat.qc.bugRecord?.deduped, true);
  });

  test('records pulled/pushed diff overview, QC PASS on clean sync, and QC WARN on conflict fork', () => {
    const bare = initBareRemote('qc-overview');
    const devA = makeDeviceEnv('qca', 'win-qca-1010');
    const devB = makeDeviceEnv('qcb', 'mac-qcb-2020');

    assert.equal(setupSync({ storeDir: devA.storeDir, env: devA.env, remoteUrl: bare, syncRole: 'primary' }).ok, true);
    saveMemory(devA.storeDir, { type: 'project', slug: 'alpha', title: 'Alpha', description: 'seed', body: 'v1' });
    const sA = syncNow({ storeDir: devA.storeDir, env: devA.env });
    assert.equal(sA.ok, true);
    assert.equal(sA.qc.verdict, 'PASS');
    assert.equal(sA.qc.checks.length, 4);
    assert.equal(sA.qc.bugRecord, null);
    assert.ok(sA.report.pushed.total >= 1);
    assert.ok(sA.report.pushed.files.some((f) => f.path === 'project/project_alpha.md'));
    assert.equal(getSyncStatus({ storeDir: devA.storeDir, env: devA.env }).lastReport.qc.verdict, 'PASS');

    assert.equal(bootstrapCloudMemory({ storeDir: devB.storeDir, env: devB.env, remoteUrl: bare, syncRole: 'replica' }).ok, true);
    saveMemory(devA.storeDir, { type: 'project', slug: 'alpha', title: 'Alpha', description: 'A2', body: 'from A' });
    assert.equal(syncNow({ storeDir: devA.storeDir, env: devA.env }).ok, true);
    saveMemory(devB.storeDir, { type: 'project', slug: 'alpha', title: 'Alpha', description: 'B2', body: 'from B' });
    const warnSync = syncNow({ storeDir: devB.storeDir, env: devB.env });
    assert.equal(warnSync.ok, true);
    assert.equal(warnSync.qc.verdict, 'WARN');
    assert.equal(warnSync.qc.bugRecord, null);
    assert.ok(warnSync.conflicts ? warnSync.conflicts.length >= 1 : warnSync.status.conflicts.length >= 1);
  });
});
