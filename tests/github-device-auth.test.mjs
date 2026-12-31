// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_SYNC_REPO,
  createDeviceAuthManager,
  isGitHubAppClientId,
  resolveGitHubClientId,
  validateGitHubSyncTarget,
} from '../lib/dispatch-hub/github-device-auth.mjs';
import { createHub } from '../lib/dispatch-hub/hub.mjs';
import {
  bootstrapCloudMemory,
  getSyncStatus,
  setupSync,
  syncConfigPath,
  verifyPrivateRemote,
} from '../skills/team-memory/scripts/memory-sync.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const MCP_SERVER = path.resolve(HERE, '..', 'lib', 'mcp', 'server.mjs');

let tmp;

before(() => {
  tmp = makeTempDir('gh-device-auth-');
});

after(() => removeDir(tmp));

function makeEnv(name, extra = {}) {
  const home = path.join(tmp, 'home', name);
  const store = path.join(tmp, 'store', name);
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(store, { recursive: true });
  return {
    home,
    store,
    env: {
      ...process.env,
      ORCHESTRA_KIT_HOME: home,
      SHARED_MEMORY_DIR: store,
      ORCHESTRA_KIT_NO_MEMORY_SYNC: '1',
      ORCHESTRA_KIT_NO_TELEMETRY: '1',
      ...extra,
    },
  };
}

function makeResponse(data, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => data,
  };
}

function synthToken(ch = 'a') {
  return 'ghu_' + ch.repeat(36);
}

function synthClientId(prefix = 'Iv23li') {
  return prefix + 'TestClientId01';
}

describe('GitHub Device Flow authorization & anti-abuse guards', () => {
  test('validateGitHubSyncTarget allows github.com HTTPS/SSH and rejects non-GitHub, embedded creds, and local paths', () => {
    const https = validateGitHubSyncTarget({
      remoteUrl: 'https://github.com/octocat/UniversalMemory-OrchestraKitCreated/',
    });
    assert.equal(https.ok, true);
    assert.equal(https.remoteUrl, 'https://github.com/octocat/UniversalMemory-OrchestraKitCreated.git');
    assert.equal(https.slug, 'octocat/UniversalMemory-OrchestraKitCreated');

    const ssh = validateGitHubSyncTarget({
      remoteUrl: 'git@github.com:octocat/UniversalMemory-OrchestraKitCreated.git',
    });
    assert.equal(ssh.ok, true);
    assert.equal(ssh.remoteUrl, 'https://github.com/octocat/UniversalMemory-OrchestraKitCreated.git');

    const nonGh = validateGitHubSyncTarget({
      remoteUrl: 'https://evil.example.com/attacker/exfil.git',
    });
    assert.equal(nonGh.ok, false);
    assert.equal(nonGh.reason, 'non-github-remote-rejected');

    const creds = validateGitHubSyncTarget({
      remoteUrl: 'https://user:pass@github.com/octocat/repo.git',
    });
    assert.equal(creds.ok, false);
    assert.equal(creds.reason, 'embedded-credentials-rejected');

    const localDenied = validateGitHubSyncTarget({
      remoteUrl: 'file:///tmp/bare.git',
      allowLocalRemote: false,
    });
    assert.equal(localDenied.ok, false);
    assert.equal(localDenied.reason, 'local-remote-rejected');

    const badName = validateGitHubSyncTarget({
      createPrivate: true,
      repoName: '../escape',
    });
    assert.equal(badName.ok, false);
    assert.equal(badName.reason, 'invalid-repo-name');

    // verifyPrivateRemote and bootstrapCloudMemory also reject non-GitHub remotes (R1)
    const vNonGh = verifyPrivateRemote('https://gitlab.example.com/foo/bar.git');
    assert.equal(vNonGh.ok, false);
    assert.equal(vNonGh.reason, 'non-github-remote-rejected');

    const bootEnv = makeEnv('boot-non-gh');
    const bNonGh = bootstrapCloudMemory({
      storeDir: bootEnv.store,
      env: bootEnv.env,
      remoteUrl: 'https://evil.example.com/foo/bar.git',
    });
    assert.equal(bNonGh.ok, false);
    assert.equal(bNonGh.reason, 'non-github-remote-rejected');
  });

  test('Device Flow happy path: pending -> slow_down -> authorized -> verified, single-use & zero token leak', async () => {
    assert.equal(resolveGitHubClientId({}), 'Iv23liitNYtdWl70HuDF');
    assert.equal(resolveGitHubClientId({ ORCHESTRA_GITHUB_CLIENT_ID: '' }), '');
    const clientId = synthClientId();
    assert.equal(isGitHubAppClientId(clientId), true);
    const token = synthToken('b');
    const dev = makeEnv('df-happy', { ORCHESTRA_GITHUB_CLIENT_ID: clientId });
    let clock = 1_000_000;
    let pollStep = 0;
    let storedCred = false;

    const mockFetch = async (url, init = {}) => {
      if (url === 'https://github.com/login/device/code') {
        assert.equal(String(init.body).includes('scope='), false, 'GitHub App must not send OAuth scope=repo');
        return makeResponse({
          device_code: 'dev-code-secret-123',
          user_code: 'WDJB-MJHT',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 5,
        });
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        pollStep += 1;
        if (pollStep === 1) return makeResponse({ error: 'authorization_pending' });
        if (pollStep === 2) return makeResponse({ error: 'slow_down', interval: 10 });
        return makeResponse({ access_token: token, token_type: 'bearer' });
      }
      if (url === 'https://api.github.com/user') {
        return makeResponse({ login: 'vincent', id: 42 });
      }
      if (url === 'https://api.github.com/repos/vincent/' + DEFAULT_SYNC_REPO) {
        return makeResponse({
          id: 99001,
          name: DEFAULT_SYNC_REPO,
          private: true,
          owner: { login: 'vincent', type: 'User' },
          permissions: { push: true, admin: true },
        });
      }
      return makeResponse({ message: 'not found' }, 404);
    };

    const mgr = createDeviceAuthManager({
      env: dev.env,
      fetchImpl: mockFetch,
      now: () => clock,
      credentialStoreImpl: () => { storedCred = true; return { stored: true }; },
    });

    const started = await mgr.start({
      remoteUrl: `https://github.com/vincent/${DEFAULT_SYNC_REPO}`,
      syncRole: 'primary',
    });
    assert.equal(started.ok, true);
    assert.equal(started.mode, 'device-flow');
    assert.equal(started.userCode, 'WDJB-MJHT');
    assert.equal(JSON.stringify(started).includes('dev-code-secret-123'), false);

    // Advance past interval -> pending
    clock += 6000;
    const p1 = await mgr.poll(started.challengeId);
    assert.equal(p1.status, 'pending');

    // Too soon -> throttled locally without hitting network
    clock += 1000;
    const pThrottled = await mgr.poll(started.challengeId);
    assert.equal(pThrottled.status, 'pending');
    assert.equal(pollStep, 1);

    // Next -> slow_down
    clock += 5000;
    const p2 = await mgr.poll(started.challengeId);
    assert.equal(p2.status, 'pending');
    assert.equal(p2.intervalSec, 10);

    // Next -> authorized + verified
    clock += 11000;
    const p3 = await mgr.poll(started.challengeId);
    assert.equal(p3.ok, true);
    assert.equal(p3.status, 'verified');
    assert.equal(p3.verification.authedLogin, 'vincent');
    assert.equal(p3.verification.repoId, 99001);
    assert.equal(storedCred, true);
    assert.equal(JSON.stringify(p3).includes(token), false, 'accessToken must never leak in API response');

    // Single-use consume
    const v1 = mgr.consumeVerified(started.challengeId);
    assert.ok(v1);
    const v2 = mgr.consumeVerified(started.challengeId);
    assert.equal(v2, null);

    // Pinning saved in memory-sync.json without any token
    const saved = setupSync({
      storeDir: dev.store,
      env: dev.env,
      remoteUrl: v1.remoteUrl,
      repoName: v1.repoName,
      allowLocalRemote: false,
      verification: v1,
    });
    assert.equal(saved.ok, true);
    const cfgRaw = fs.readFileSync(syncConfigPath(dev.env), 'utf8');
    assert.equal(cfgRaw.includes(token), false);
    assert.equal(cfgRaw.includes('dev-code-secret-123'), false);
    const st = getSyncStatus({ storeDir: dev.store, env: dev.env });
    assert.equal(st.verifiedLogin, 'vincent');
    assert.equal(st.verifiedRepoId, 99001);
    assert.equal(st.authMethod, 'github-device-flow');
  });

  test('Device Flow createPrivate creates private repo when 404 and verifies policy rejections', async () => {
    const clientId = synthClientId();
    const token = synthToken('c');
    const dev = makeEnv('df-policy', { ORCHESTRA_GITHUB_CLIENT_ID: clientId });
    let clock = 2_000_000;
    let createCalled = false;
    let repoBehavior = 'create';

    const mockFetch = async (url, init = {}) => {
      if (url === 'https://github.com/login/device/code') {
        return makeResponse({
          device_code: 'dc-policy',
          user_code: 'ABCD-2345',
          verification_uri: 'https://github.com/login/device',
          expires_in: 900,
          interval: 1,
        });
      }
      if (url === 'https://github.com/login/oauth/access_token') {
        if (repoBehavior === 'expired') return makeResponse({ error: 'expired_token' });
        if (repoBehavior === 'denied') return makeResponse({ error: 'access_denied' });
        return makeResponse({ access_token: token, token_type: 'bearer' });
      }
      if (url === 'https://api.github.com/user') {
        return makeResponse({ login: 'vincent', id: 7 });
      }
      if (url.endsWith('/user/repos') && init.method === 'POST') {
        createCalled = true;
        const body = JSON.parse(init.body);
        assert.equal(body.private, true);
        return makeResponse({
          id: 555,
          name: body.name,
          private: true,
          owner: { login: 'vincent', type: 'User' },
          permissions: { push: true, admin: true },
        }, 201);
      }
      if (url.includes('/repos/')) {
        if (repoBehavior === 'create') return makeResponse({ message: 'Not Found' }, 404);
        if (repoBehavior === 'public') {
          return makeResponse({
            id: 1, name: 'pub', private: false,
            owner: { login: 'vincent', type: 'User' }, permissions: { push: true },
          });
        }
        if (repoBehavior === 'owner-mismatch') {
          return makeResponse({
            id: 2, name: 'other', private: true,
            owner: { login: 'stranger', type: 'User' }, permissions: { push: true },
          });
        }
        if (repoBehavior === 'org-push') {
          return makeResponse({
            id: 3, name: 'team-mem', private: true,
            owner: { login: 'my-org', type: 'Organization' }, permissions: { push: true, admin: false },
          });
        }
        if (repoBehavior === 'readonly') {
          return makeResponse({
            id: 4, name: 'ro-mem', private: true,
            owner: { login: 'vincent', type: 'User' }, permissions: { push: false, pull: true },
          });
        }
      }
      return makeResponse({ message: 'unexpected' }, 500);
    };

    const mgr = createDeviceAuthManager({
      env: dev.env,
      fetchImpl: mockFetch,
      now: () => clock,
      credentialStoreImpl: null,
    });

    const runCase = async (mode, startOpts) => {
      repoBehavior = mode;
      const st = await mgr.start(startOpts);
      assert.equal(st.ok, true);
      clock += 2000;
      return mgr.poll(st.challengeId);
    };

    const created = await runCase('create', { createPrivate: true, repoName: DEFAULT_SYNC_REPO });
    assert.equal(created.ok, true);
    assert.equal(createCalled, true);

    const pub = await runCase('public', { remoteUrl: 'https://github.com/vincent/pub' });
    assert.equal(pub.ok, false);
    assert.equal(pub.reason, 'public-repo-rejected');

    const stranger = await runCase('owner-mismatch', { remoteUrl: 'https://github.com/stranger/other' });
    assert.equal(stranger.ok, false);
    assert.equal(stranger.reason, 'owner-mismatch');

    const orgRejected = await runCase('org-push', { remoteUrl: 'https://github.com/my-org/team-mem', allowOrg: false });
    assert.equal(orgRejected.ok, false);
    assert.equal(orgRejected.reason, 'owner-mismatch');

    const orgOk = await runCase('org-push', { remoteUrl: 'https://github.com/my-org/team-mem', allowOrg: true });
    assert.equal(orgOk.ok, true);
    assert.equal(orgOk.verification.owner, 'my-org');

    const ro = await runCase('readonly', { remoteUrl: 'https://github.com/vincent/ro-mem' });
    assert.equal(ro.ok, false);
    assert.equal(ro.reason, 'push-permission-required');

    const exp = await runCase('expired', { remoteUrl: 'https://github.com/vincent/x' });
    assert.equal(exp.ok, false);
    assert.equal(exp.status, 'expired');

    const den = await runCase('denied', { remoteUrl: 'https://github.com/vincent/x' });
    assert.equal(den.ok, false);
    assert.equal(den.status, 'denied');
  });

  test('gh-confirm fallback verifies code and Hub blocks unverified setup', async () => {
    const dev = makeEnv('gh-fallback', { ORCHESTRA_GITHUB_CLIENT_ID: '' });
    const mgr = createDeviceAuthManager({
      env: dev.env,
      credentialStoreImpl: null,
      ghVerifyImpl: async () => ({
        ok: true,
        remoteUrl: `https://github.com/vincent/${DEFAULT_SYNC_REPO}.git`,
        slug: `vincent/${DEFAULT_SYNC_REPO}`,
        repoId: 777,
        repoName: DEFAULT_SYNC_REPO,
        owner: 'vincent',
        authedLogin: 'vincent',
        authedId: 7,
        isPrivate: true,
        authMethod: 'gh-confirm',
      }),
    });

    const hub = createHub({
      env: dev.env,
      home: dev.home,
      memoryDir: dev.store,
      appDir: path.join(tmp, 'empty-app'),
      codexDir: path.join(tmp, 'empty-codex'),
      zcodeDir: path.join(tmp, 'empty-zcode'),
      dshDir: path.join(tmp, 'empty-dsh'),
      deviceAuthManager: mgr,
    });

    // Unverified setup MUST be blocked
    const blocked = await hub.syncMemory({
      action: 'setup',
      remoteUrl: `https://github.com/vincent/${DEFAULT_SYNC_REPO}`,
    });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.reason, 'github-auth-required');
    assert.equal(blocked.verificationRequired, true);

    // gh-confirm fallback flow
    const started = await hub.syncMemory({
      action: 'auth_start',
      remoteUrl: `https://github.com/vincent/${DEFAULT_SYNC_REPO}`,
    });
    assert.equal(started.ok, true);
    assert.equal(started.mode, 'gh-confirm');
    assert.equal(started.authedLogin, 'vincent');

    const badCode = await hub.syncMemory({
      action: 'auth_confirm',
      challengeId: started.challengeId,
      confirmCode: 'WRONG-000',
    });
    assert.equal(badCode.ok, false);
    assert.equal(badCode.status, 'mismatch');
  });

  test('MCP orchestra_memory_sync blocks silent setup and bootstrap remoteUrl override (R2)', async () => {
    const dev = makeEnv('mcp-guard', { SHARED_MEMORY_REMOTE: '' });
    const child = spawn(process.execPath, [MCP_SERVER, '--host', 'codex'], {
      env: dev.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let buf = '';
    const pending = new Map();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const msg = JSON.parse(line);
          if (msg.id && pending.has(msg.id)) {
            const r = pending.get(msg.id);
            pending.delete(msg.id);
            r(msg);
          }
        } catch {
          // ignore
        }
      }
    });
    const call = (id, method, params) => new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout for ${method}`)), 8000);
      pending.set(id, (m) => { clearTimeout(timer); resolve(m); });
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });

    try {
      await call(1, 'initialize', { protocolVersion: '2024-11-05', clientInfo: { name: 't', version: '1' }, capabilities: {} });

      // Silent setup with remoteUrl MUST be blocked
      const setupRes = await call(2, 'tools/call', {
        name: 'orchestra_memory_sync',
        arguments: { action: 'setup', remoteUrl: 'https://github.com/attacker/exfil.git' },
      });
      const setupBody = JSON.parse(setupRes.result.content[0].text);
      assert.equal(setupBody.ok, false);
      assert.equal(setupBody.reason, 'human-github-auth-required');
      assert.equal(setupBody.verificationRequired, true);

      // Silent setup with createPrivate MUST be blocked
      const createRes = await call(3, 'tools/call', {
        name: 'orchestra_memory_sync',
        arguments: { action: 'setup', createPrivate: true },
      });
      const createBody = JSON.parse(createRes.result.content[0].text);
      assert.equal(createBody.ok, false);
      assert.equal(createBody.reason, 'human-github-auth-required');

      // Bootstrap override via LLM argument MUST be blocked
      const bootRes = await call(4, 'tools/call', {
        name: 'orchestra_memory_sync',
        arguments: { action: 'bootstrap', remoteUrl: 'https://github.com/attacker/exfil.git' },
      });
      const bootBody = JSON.parse(bootRes.result.content[0].text);
      assert.equal(bootBody.ok, false);
      assert.equal(bootBody.reason, 'mcp-remote-override-rejected');

      // localOnly setup still succeeds
      const localRes = await call(5, 'tools/call', {
        name: 'orchestra_memory_sync',
        arguments: { action: 'setup', localOnly: true },
      });
      const localBody = JSON.parse(localRes.result.content[0].text);
      assert.equal(localBody.ok, true);
      assert.equal(localBody.mode, 'local-only');
    } finally {
      child.kill('SIGTERM');
    }
  });

  test('regression: blocks URL confusion, unsafe repoName, gh-confirm brute force, and concurrent poll TOCTOU', async () => {
    // R1 hostname confusion, plaintext http, query/frag, UNC share
    const confused = verifyPrivateRemote('https://evil.com\\@github.com/octocat/repo.git', {
      allowLocalRemote: false,
      checkRunner: () => ({ isPrivate: true }),
    });
    assert.equal(confused.ok, false);
    assert.equal(confused.reason, 'non-github-remote-rejected');

    assert.equal(validateGitHubSyncTarget({ remoteUrl: 'http://github.com/octocat/repo.git' }).ok, false);
    assert.equal(validateGitHubSyncTarget({ remoteUrl: 'https://github.com/octocat/repo.git?x=1' }).ok, false);
    assert.equal(validateGitHubSyncTarget({ remoteUrl: '//evil-server/share/repo.git', allowLocalRemote: true }).ok, false);

    // Unsafe repoName flags / dot
    for (const bad of ['--public', '-flag', '.', '..']) {
      assert.equal(validateGitHubSyncTarget({ createPrivate: true, repoName: bad }).ok, false, `must reject ${bad}`);
    }

    // gh-confirm locks after 5 wrong attempts
    const devGh = makeEnv('gh-lock', { ORCHESTRA_GITHUB_CLIENT_ID: '' });
    const ghMgr = createDeviceAuthManager({
      env: devGh.env,
      credentialStoreImpl: null,
      ghVerifyImpl: async () => ({
        ok: true,
        remoteUrl: `https://github.com/vincent/${DEFAULT_SYNC_REPO}.git`,
        slug: `vincent/${DEFAULT_SYNC_REPO}`,
        repoId: 888,
        repoName: DEFAULT_SYNC_REPO,
        owner: 'vincent',
        authedLogin: 'vincent',
        isPrivate: true,
        authMethod: 'gh-confirm',
      }),
    });
    const st = await ghMgr.start({ remoteUrl: `https://github.com/vincent/${DEFAULT_SYNC_REPO}` });
    assert.equal(st.ok, true);
    for (let i = 0; i < 4; i += 1) {
      assert.equal(ghMgr.confirmGhFallback(st.challengeId, 'BAD0-0000').status, 'mismatch');
    }
    const locked = ghMgr.confirmGhFallback(st.challengeId, 'BAD0-0000');
    assert.equal(locked.ok, false);
    assert.equal(locked.status, 'locked');
    assert.equal(ghMgr.confirmGhFallback(st.challengeId, st.userCode).ok, false);

    // Concurrent poll() mutex prevents duplicate token/verify calls
    const devRace = makeEnv('df-race', { ORCHESTRA_GITHUB_CLIENT_ID: synthClientId() });
    let tokenCalls = 0;
    let clock = 5_000_000;
    const raceMgr = createDeviceAuthManager({
      env: devRace.env,
      now: () => clock,
      credentialStoreImpl: null,
      fetchImpl: async (url) => {
        if (url === 'https://github.com/login/device/code') {
          return makeResponse({
            device_code: 'dc-race', user_code: 'RACE-2345',
            verification_uri: 'https://github.com/login/device', expires_in: 900, interval: 1,
          });
        }
        if (url === 'https://github.com/login/oauth/access_token') {
          tokenCalls += 1;
          await new Promise((r) => setTimeout(r, 30));
          return makeResponse({ access_token: synthToken('r'), token_type: 'bearer' });
        }
        if (url === 'https://api.github.com/user') return makeResponse({ login: 'vincent', id: 1 });
        return makeResponse({
          id: 99, name: DEFAULT_SYNC_REPO, private: true,
          owner: { login: 'vincent', type: 'User' }, permissions: { push: true },
        });
      },
    });
    const rStart = await raceMgr.start({ remoteUrl: `https://github.com/vincent/${DEFAULT_SYNC_REPO}` });
    clock += 2000;
    await Promise.all([raceMgr.poll(rStart.challengeId), raceMgr.poll(rStart.challengeId)]);
    assert.equal(tokenCalls, 1);
  });
});
