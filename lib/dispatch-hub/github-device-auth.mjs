// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// RFC 8628 GitHub Device Flow authorization, repo ownership/privacy/push verification,
// and single-use in-memory challenge manager for Orchestra Kit memory sync.
// Zero third-party dependencies.

import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_SYNC_REPO = 'UniversalMemory-OrchestraKitCreated';
// Public GitHub App Client ID (RFC 8628 Device Flow requires no client_secret).
// Can be overridden at runtime via ORCHESTRA_GITHUB_CLIENT_ID.
export const DEFAULT_GITHUB_CLIENT_ID = 'Iv23liitNYtdWl70HuDF';

const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code';
const GITHUB_ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
const GITHUB_API_BASE = 'https://api.github.com';
const GITHUB_VERIFICATION_URI = 'https://github.com/login/device';
const USER_AGENT = 'orchestra-kit-memory-sync';
const REPO_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;
const MAX_ACTIVE_CHALLENGES = 8;
const GH_CONFIRM_TTL_MS = 10 * 60 * 1000;
const VERIFIED_TTL_MS = 5 * 60 * 1000;
const HTTP_TIMEOUT_MS = 15_000;

function scrubSecretText(text) {
  return String(text || '')
    .replace(/\bgh[pousr]_[A-Za-z0-9_]{12,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{12,}\b/g, '[REDACTED_GH_TOKEN]')
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]{12,}/gi, 'Bearer [REDACTED]');
}

function resolveBin(name, env = process.env) {
  const dirs = String(env.PATH || env.Path || '').split(path.delimiter).filter(Boolean);
  const isWin = process.platform === 'win32';
  const exts = isWin
    ? [...String(env.PATHEXT || '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean), '']
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, `${name}${ext}`);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // continue
      }
    }
  }
  const fallbacks = isWin
    ? (name === 'gh'
        ? [
            'C:\\Program Files\\GitHub CLI\\gh.exe',
            'C:\\Program Files (x86)\\GitHub CLI\\gh.exe',
            env.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, 'Programs', 'GitHub CLI', 'gh.exe') : '',
          ]
        : name === 'git'
          ? [
              'C:\\Program Files\\Git\\cmd\\git.exe',
              'C:\\Program Files\\Git\\bin\\git.exe',
              'C:\\Program Files (x86)\\Git\\cmd\\git.exe',
            ]
          : [])
    : (name === 'gh'
        ? ['/opt/homebrew/bin/gh', '/usr/local/bin/gh', '/usr/bin/gh']
        : name === 'git'
          ? ['/opt/homebrew/bin/git', '/usr/local/bin/git', '/usr/bin/git']
          : []);
  for (const candidate of fallbacks) {
    if (!candidate) continue;
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // continue
    }
  }
  return name;
}

function isLocalPath(raw) {
  const s = String(raw || '').trim();
  if (!s) return false;
  if (/^file:\/\//i.test(s)) return true;
  if (/^[a-zA-Z]:[\\/]/.test(s)) return true;
  if (s.startsWith('/') || s.startsWith('./') || s.startsWith('../')) return true;
  return false;
}

function hasEmbeddedCredentials(raw) {
  const s = String(raw || '').trim();
  if (!/^https?:\/\//i.test(s)) return false;
  try {
    const u = new URL(s);
    return Boolean(u.username || u.password);
  } catch {
    return false;
  }
}

export function resolveGitHubClientId(env = process.env) {
  if (env && Object.prototype.hasOwnProperty.call(env, 'ORCHESTRA_GITHUB_CLIENT_ID') && env.ORCHESTRA_GITHUB_CLIENT_ID !== undefined) {
    return String(env.ORCHESTRA_GITHUB_CLIENT_ID).trim();
  }
  return DEFAULT_GITHUB_CLIENT_ID;
}

export function isGitHubAppClientId(clientId) {
  return /^Iv[0-9A-Za-z]/i.test(String(clientId || '').trim());
}

export function validateGitHubSyncTarget({
  remoteUrl = '',
  createPrivate = false,
  repoName = DEFAULT_SYNC_REPO,
  allowLocalRemote = false,
} = {}) {
  const raw = String(remoteUrl || '').trim();
  const safeRepoName = String(repoName || DEFAULT_SYNC_REPO).trim() || DEFAULT_SYNC_REPO;

  if (createPrivate && !raw) {
    if (!REPO_NAME_RE.test(safeRepoName) || safeRepoName.includes('..') || safeRepoName.includes('/')) {
      return {
        ok: false,
        reason: 'invalid-repo-name',
        error: 'Invalid repository name. Start with a letter or digit and use 1-100 letters, digits, dot, underscore, or hyphen.',
      };
    }
    return { ok: true, mode: 'create', repoName: safeRepoName };
  }

  if (!raw) {
    return { ok: false, reason: 'missing-remote', error: 'A private github.com repository URL is required.' };
  }

  if (/[\r\n\t]/.test(raw)) {
    return { ok: false, reason: 'non-github-remote-rejected', error: 'Invalid characters in repository URL.' };
  }

  if (/^\/\//.test(raw) || /^\\\\/.test(raw)) {
    return {
      ok: false,
      reason: 'non-github-remote-rejected',
      error: 'UNC network paths are not allowed for memory sync.',
    };
  }

  if (hasEmbeddedCredentials(raw)) {
    return {
      ok: false,
      reason: 'embedded-credentials-rejected',
      error: 'Do not embed usernames or tokens inside the repository URL.',
    };
  }

  if (isLocalPath(raw)) {
    if (!allowLocalRemote) {
      return {
        ok: false,
        reason: 'local-remote-rejected',
        error: 'Local filesystem paths are not allowed for GitHub memory sync binding.',
      };
    }
    return { ok: true, mode: 'local', remoteUrl: raw };
  }

  if (/[\\?#\s]/.test(raw)) {
    return {
      ok: false,
      reason: 'non-github-remote-rejected',
      error: 'Only clean private https://github.com/<owner>/<repo>.git URLs are allowed for memory sync.',
    };
  }

  let owner = '';
  let repo = '';
  if (/^https:\/\//i.test(raw)) {
    let parsed;
    try {
      parsed = new URL(raw);
    } catch {
      return {
        ok: false,
        reason: 'non-github-remote-rejected',
        error: 'Only private github.com repositories are allowed for memory sync.',
      };
    }
    if (
      parsed.protocol !== 'https:'
      || parsed.hostname.toLowerCase() !== 'github.com'
      || parsed.port !== ''
      || parsed.username !== ''
      || parsed.password !== ''
      || parsed.search !== ''
      || parsed.hash !== ''
    ) {
      return {
        ok: false,
        reason: 'non-github-remote-rejected',
        error: 'Only private github.com repositories are allowed for memory sync.',
      };
    }
    const pathMatch = /^\/([^/]+)\/([^/]+?)(?:\.git)?\/?$/.exec(parsed.pathname);
    if (!pathMatch) {
      return {
        ok: false,
        reason: 'non-github-remote-rejected',
        error: 'Only private github.com repositories are allowed for memory sync.',
      };
    }
    owner = pathMatch[1];
    repo = pathMatch[2];
  } else {
    const sshMatch = /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i.exec(raw);
    if (!sshMatch) {
      return {
        ok: false,
        reason: 'non-github-remote-rejected',
        error: 'Only private github.com repositories are allowed for memory sync.',
      };
    }
    owner = sshMatch[1];
    repo = sshMatch[2];
  }

  if (!REPO_NAME_RE.test(owner) || !REPO_NAME_RE.test(repo) || owner.includes('..') || repo.includes('..')) {
    return {
      ok: false,
      reason: 'invalid-github-slug',
      error: 'Invalid GitHub owner or repository name.',
    };
  }

  const slug = `${owner}/${repo}`;
  return {
    ok: true,
    mode: 'bind',
    remoteUrl: `https://github.com/${slug}.git`,
    owner,
    repo,
    slug,
  };
}

function makeAbortSignal(timeoutMs = HTTP_TIMEOUT_MS) {
  if (typeof AbortSignal?.timeout === 'function') return AbortSignal.timeout(timeoutMs);
  return undefined;
}

async function fetchJson(fetchImpl, url, opts = {}) {
  const res = await fetchImpl(url, {
    ...opts,
    signal: opts.signal || makeAbortSignal(HTTP_TIMEOUT_MS),
  });
  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { ok: res.ok, status: res.status, data };
}

export async function requestDeviceCode({
  clientId,
  fetchImpl = globalThis.fetch,
} = {}) {
  const id = String(clientId || '').trim();
  if (!id) {
    return { ok: false, reason: 'missing-client-id', error: 'GitHub client_id is not configured.' };
  }
  const params = new URLSearchParams({ client_id: id });
  if (!isGitHubAppClientId(id)) {
    params.set('scope', 'repo');
  }
  try {
    const { ok, status, data } = await fetchJson(fetchImpl, GITHUB_DEVICE_CODE_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
      },
      body: params.toString(),
    });
    if (!ok || !data?.device_code || !data?.user_code) {
      return {
        ok: false,
        reason: data?.error || 'device-code-failed',
        error: scrubSecretText(data?.error_description || data?.error || `GitHub device code request failed (HTTP ${status})`),
      };
    }
    const rawUri = String(data.verification_uri || '');
    const safeUri = /^https:\/\/github\.com\//i.test(rawUri) ? rawUri : GITHUB_VERIFICATION_URI;
    return {
      ok: true,
      deviceCode: String(data.device_code),
      userCode: String(data.user_code),
      verificationUri: safeUri,
      expiresIn: Math.max(60, Number(data.expires_in) || 900),
      interval: Math.max(1, Number(data.interval) || 5),
    };
  } catch (err) {
    return {
      ok: false,
      reason: 'network-error',
      error: scrubSecretText(err?.message || 'Network error while requesting GitHub device code'),
    };
  }
}

export async function pollDeviceToken({
  clientId,
  deviceCode,
  fetchImpl = globalThis.fetch,
} = {}) {
  const id = String(clientId || '').trim();
  const code = String(deviceCode || '').trim();
  if (!id || !code) {
    return { status: 'error', reason: 'missing-params', error: 'Missing client_id or device_code.' };
  }
  const params = new URLSearchParams({
    client_id: id,
    device_code: code,
    grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
  });
  try {
    const { data } = await fetchJson(fetchImpl, GITHUB_ACCESS_TOKEN_URL, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/x-www-form-urlencoded',
        'User-Agent': USER_AGENT,
      },
      body: params.toString(),
    });
    if (data?.access_token) {
      return {
        status: 'authorized',
        accessToken: String(data.access_token),
        tokenType: String(data.token_type || 'bearer'),
        scope: String(data.scope || ''),
      };
    }
    const err = String(data?.error || '');
    if (err === 'authorization_pending') return { status: 'pending' };
    if (err === 'slow_down') {
      return {
        status: 'slow_down',
        interval: Math.max(5, Number(data?.interval) || 10),
      };
    }
    if (err === 'expired_token') {
      return { status: 'expired', error: 'GitHub authorization code expired. Start verification again.' };
    }
    if (err === 'access_denied') {
      return { status: 'denied', error: 'GitHub authorization was denied by the user.' };
    }
    return {
      status: 'error',
      reason: err || 'token-poll-failed',
      error: scrubSecretText(data?.error_description || err || 'Failed to exchange GitHub device code.'),
    };
  } catch (err) {
    return {
      status: 'error',
      reason: 'network-error',
      error: scrubSecretText(err?.message || 'Network error while polling GitHub authorization status.'),
    };
  }
}

function evaluateRepoPolicy({ repoData, authedLogin, authedId, allowOrg = false, authMethod = 'github-device-flow' }) {
  if (!repoData || typeof repoData !== 'object') {
    return { ok: false, reason: 'repo-not-accessible', error: 'Invalid repository metadata returned by GitHub.' };
  }
  if (repoData.private !== true) {
    return {
      ok: false,
      reason: 'public-repo-rejected',
      error: 'Refusing to bind a public repository. Shared memory must use a private repository.',
    };
  }
  const hasPush = repoData.permissions?.push === true
    || ['ADMIN', 'MAINTAIN', 'WRITE'].includes(String(repoData.viewerPermission || '').toUpperCase());
  if (!hasPush) {
    return {
      ok: false,
      reason: 'push-permission-required',
      error: 'Write (push) permission is required on the target repository.',
    };
  }
  const ownerLogin = String(repoData.owner?.login || '');
  const ownerType = String(repoData.owner?.type || '');
  const ownerMatch = ownerLogin.toLowerCase() === String(authedLogin || '').toLowerCase();
  if (!ownerMatch) {
    if (!allowOrg) {
      return {
        ok: false,
        reason: 'owner-mismatch',
        error: `Repository owner (@${ownerLogin}) does not match authenticated GitHub account (@${authedLogin}). Enable "Allow org private repo" only for trusted organizations.`,
      };
    }
    const isOrg = ownerType.toLowerCase() === 'organization';
    const orgWrite = repoData.permissions?.admin === true || hasPush;
    if (!isOrg || !orgWrite) {
      return {
        ok: false,
        reason: 'owner-mismatch',
        error: `Repository (@${ownerLogin}/${repoData.name}) is not an organization repository you have write access to.`,
      };
    }
  }
  const slug = `${ownerLogin}/${repoData.name}`;
  return {
    ok: true,
    remoteUrl: `https://github.com/${slug}.git`,
    slug,
    repoId: repoData.id ?? repoData.databaseId ?? null,
    repoName: String(repoData.name || ''),
    owner: ownerLogin,
    authedLogin: String(authedLogin || ''),
    authedId: authedId ?? null,
    isPrivate: true,
    authMethod,
  };
}

export async function verifyAuthorizedGitHubTarget({
  accessToken,
  remoteUrl = '',
  createPrivate = false,
  repoName = DEFAULT_SYNC_REPO,
  allowOrg = false,
  fetchImpl = globalThis.fetch,
} = {}) {
  const token = String(accessToken || '').trim();
  if (!token) return { ok: false, reason: 'missing-token', error: 'Missing GitHub authorization token.' };
  const target = validateGitHubSyncTarget({ remoteUrl, createPrivate, repoName, allowLocalRemote: false });
  if (!target.ok) return target;

  const headers = {
    Authorization: `Bearer ${token}`,
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': USER_AGENT,
  };

  try {
    const userRes = await fetchJson(fetchImpl, `${GITHUB_API_BASE}/user`, { method: 'GET', headers });
    if (!userRes.ok || !userRes.data?.login) {
      return {
        ok: false,
        reason: 'user-lookup-failed',
        error: scrubSecretText(userRes.data?.message || `Failed to verify GitHub identity (HTTP ${userRes.status}).`),
      };
    }
    const authedLogin = String(userRes.data.login);
    const authedId = userRes.data.id ?? null;

    let owner = target.owner || authedLogin;
    let repo = target.repo || target.repoName;
    let repoRes = await fetchJson(fetchImpl, `${GITHUB_API_BASE}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`, {
      method: 'GET',
      headers,
    });

    if (target.mode === 'create' && repoRes.status === 404) {
      const createRes = await fetchJson(fetchImpl, `${GITHUB_API_BASE}/user/repos`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: target.repoName,
          private: true,
          description: 'Private shared memory store for Orchestra Kit',
          auto_init: false,
        }),
      });
      if (!createRes.ok) {
        return {
          ok: false,
          reason: 'repo-create-failed',
          error: scrubSecretText(createRes.data?.message || `Failed to create private repository (HTTP ${createRes.status}).`),
        };
      }
      repoRes = createRes;
    }

    if (!repoRes.ok) {
      return {
        ok: false,
        reason: 'repo-not-accessible',
        error: 'Repository not found or not authorized for Orchestra Kit. If using the GitHub App, grant access to this private repo at https://github.com/settings/installations.',
      };
    }

    return evaluateRepoPolicy({
      repoData: repoRes.data,
      authedLogin,
      authedId,
      allowOrg,
      authMethod: 'github-device-flow',
    });
  } catch (err) {
    return {
      ok: false,
      reason: 'network-error',
      error: scrubSecretText(err?.message || 'Network error while verifying repository ownership.'),
    };
  }
}

export function approveGitCredentialIfMissing({
  remoteUrl,
  accessToken,
  env = process.env,
  spawnImpl = spawnSync,
} = {}) {
  const token = String(accessToken || '').trim();
  const cleanUrl = String(remoteUrl || '').trim();
  if (!token || !cleanUrl || /[\r\n]/.test(token) || /[\r\n]/.test(cleanUrl)) {
    return { stored: false, reusedExisting: false };
  }
  const gitBin = resolveBin('git', env);
  const gitEnv = { ...env, GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const probe = spawnImpl(gitBin, ['ls-remote', cleanUrl], {
    env: gitEnv,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  if (probe?.status === 0) {
    return { stored: false, reusedExisting: true };
  }
  const input = `protocol=https\nhost=github.com\nusername=x-access-token\npassword=${token}\n\n`;
  const approve = spawnImpl(gitBin, ['credential', 'approve'], {
    env: gitEnv,
    input,
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });
  return { stored: approve?.status === 0, reusedExisting: false };
}

function defaultGhVerify({ target, allowOrg = false, env = process.env }) {
  const ghBin = resolveBin('gh', env);
  const ghEnv = { ...env, GH_PROMPT_DISABLED: '1', GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'never' };
  const userRes = spawnSync(ghBin, ['api', 'user'], {
    env: ghEnv,
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
  if (userRes.status !== 0) {
    return {
      ok: false,
      reason: 'gh-unavailable',
      error: 'GitHub CLI (gh) is unavailable or not signed in. Set ORCHESTRA_GITHUB_CLIENT_ID for native Device Flow or run "gh auth login".',
    };
  }
  let authedUser;
  try {
    authedUser = JSON.parse(String(userRes.stdout || '{}'));
  } catch {
    return { ok: false, reason: 'gh-parse-error', error: 'Failed to parse GitHub user info from gh CLI.' };
  }
  const authedLogin = String(authedUser?.login || '');
  const authedId = authedUser?.id ?? null;
  if (!authedLogin) {
    return { ok: false, reason: 'gh-unavailable', error: 'Unable to determine signed-in GitHub login from gh CLI.' };
  }

  const owner = target.owner || authedLogin;
  const repo = target.repo || target.repoName;
  let repoRes = spawnSync(ghBin, ['api', `repos/${owner}/${repo}`], {
    env: ghEnv,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
  });

  if (target.mode === 'create' && repoRes.status !== 0) {
    const createRes = spawnSync(ghBin, ['repo', 'create', target.repoName, '--private'], {
      env: ghEnv,
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    });
    if (createRes.status !== 0 && !/already exists/i.test(String(createRes.stderr || ''))) {
      return {
        ok: false,
        reason: 'repo-create-failed',
        error: scrubSecretText(createRes.stderr || 'Failed to create private repository via gh CLI.'),
      };
    }
    repoRes = spawnSync(ghBin, ['api', `repos/${owner}/${repo}`], {
      env: ghEnv,
      encoding: 'utf8',
      timeout: 20_000,
      windowsHide: true,
    });
  }

  if (repoRes.status !== 0) {
    return {
      ok: false,
      reason: 'repo-not-accessible',
      error: scrubSecretText(repoRes.stderr || `Repository ${owner}/${repo} is not accessible via gh CLI.`),
    };
  }
  let repoData;
  try {
    repoData = JSON.parse(String(repoRes.stdout || '{}'));
  } catch {
    return { ok: false, reason: 'gh-parse-error', error: 'Failed to parse repository metadata from gh CLI.' };
  }
  return evaluateRepoPolicy({
    repoData,
    authedLogin,
    authedId,
    allowOrg,
    authMethod: 'gh-confirm',
  });
}

function generateConfirmCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const buf = randomBytes(8);
  let out = '';
  for (let i = 0; i < 8; i += 1) {
    if (i === 4) out += '-';
    out += alphabet[buf[i] % alphabet.length];
  }
  return out;
}

function normalizeCode(raw) {
  return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function codesMatch(a, b) {
  const left = Buffer.from(normalizeCode(a), 'utf8');
  const right = Buffer.from(normalizeCode(b), 'utf8');
  if (left.length === 0 || left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export function createDeviceAuthManager({
  env = process.env,
  fetchImpl = globalThis.fetch,
  now = () => Date.now(),
  ghVerifyImpl = null,
  credentialStoreImpl = approveGitCredentialIfMissing,
} = {}) {
  const challenges = new Map();

  function prune() {
    const t = now();
    for (const [id, ch] of challenges.entries()) {
      if (t > ch.expiresAt) {
        ch.deviceCode = '';
        challenges.delete(id);
      }
    }
    while (challenges.size >= MAX_ACTIVE_CHALLENGES) {
      const oldestKey = challenges.keys().next().value;
      if (!oldestKey) break;
      const oldest = challenges.get(oldestKey);
      if (oldest) oldest.deviceCode = '';
      challenges.delete(oldestKey);
    }
  }

  function sanitizeTargetView(target) {
    if (target.mode === 'create') {
      return { mode: 'create', repoName: target.repoName };
    }
    return {
      mode: 'bind',
      remoteUrl: target.remoteUrl,
      owner: target.owner,
      repo: target.repo,
      slug: target.slug,
    };
  }

  async function start({
    remoteUrl = '',
    createPrivate = false,
    repoName = DEFAULT_SYNC_REPO,
    syncRole = 'primary',
    branch = 'main',
    allowOrg = false,
  } = {}) {
    prune();
    const target = validateGitHubSyncTarget({
      remoteUrl,
      createPrivate,
      repoName,
      allowLocalRemote: false,
    });
    if (!target.ok) return target;

    const safeRole = syncRole === 'replica' ? 'replica' : 'primary';
    const safeBranch = String(branch || 'main').trim() || 'main';
    const clientId = resolveGitHubClientId(env);

    if (clientId) {
      const dc = await requestDeviceCode({ clientId, fetchImpl });
      if (!dc.ok) return dc;
      const challengeId = randomUUID();
      const t = now();
      const expiresAt = t + dc.expiresIn * 1000;
      const intervalSec = Math.max(1, dc.interval);
      challenges.set(challengeId, {
        challengeId,
        mode: 'device-flow',
        status: 'pending',
        clientId,
        deviceCode: dc.deviceCode,
        userCode: dc.userCode,
        verificationUri: dc.verificationUri,
        intervalSec,
        nextPollAt: t + intervalSec * 1000,
        polling: false,
        attempts: 0,
        expiresAt,
        target,
        syncRole: safeRole,
        branch: safeBranch,
        allowOrg: Boolean(allowOrg),
        verification: null,
      });
      return {
        ok: true,
        mode: 'device-flow',
        status: 'pending',
        challengeId,
        userCode: dc.userCode,
        verificationUri: dc.verificationUri,
        expiresAt,
        intervalSec,
        target: sanitizeTargetView(target),
      };
    }

    // Fallback when no GitHub App client_id is configured: verify via gh CLI + human confirmation code
    const verified = typeof ghVerifyImpl === 'function'
      ? await ghVerifyImpl({ target, allowOrg: Boolean(allowOrg), env })
      : defaultGhVerify({ target, allowOrg: Boolean(allowOrg), env });
    if (!verified?.ok) return verified;

    const challengeId = randomUUID();
    const userCode = generateConfirmCode();
    const expiresAt = now() + GH_CONFIRM_TTL_MS;
    challenges.set(challengeId, {
      challengeId,
      mode: 'gh-confirm',
      status: 'pending',
      deviceCode: '',
      userCode,
      verificationUri: '',
      intervalSec: 0,
      nextPollAt: 0,
      polling: false,
      attempts: 0,
      expiresAt,
      target,
      syncRole: safeRole,
      branch: safeBranch,
      allowOrg: Boolean(allowOrg),
      verification: {
        ...verified,
        authMethod: verified.authMethod || 'gh-confirm',
        verifiedAt: new Date(now()).toISOString(),
        syncRole: safeRole,
        branch: safeBranch,
      },
    });
    return {
      ok: true,
      mode: 'gh-confirm',
      status: 'pending',
      challengeId,
      userCode,
      authedLogin: verified.authedLogin,
      expiresAt,
      target: {
        mode: target.mode,
        remoteUrl: verified.remoteUrl,
        owner: verified.owner,
        repo: verified.repoName,
        slug: verified.slug,
      },
    };
  }

  async function poll(challengeId) {
    const id = String(challengeId || '').trim();
    const ch = challenges.get(id);
    if (!ch) {
      return { ok: false, status: 'expired', reason: 'challenge-not-found', error: 'Authorization challenge not found or expired.' };
    }
    const t = now();
    if (t > ch.expiresAt) {
      ch.deviceCode = '';
      challenges.delete(id);
      return { ok: false, status: 'expired', reason: 'expired_token', error: 'GitHub authorization code expired. Start verification again.' };
    }
    if (ch.status === 'verified' && ch.verification) {
      return { ok: true, status: 'verified', mode: ch.mode, verification: { ...ch.verification } };
    }
    if (ch.mode === 'gh-confirm') {
      return { ok: true, status: 'pending', mode: 'gh-confirm', expiresAt: ch.expiresAt };
    }
    if (ch.polling) {
      return { ok: true, status: 'pending', mode: ch.mode, nextPollInMs: ch.intervalSec * 1000 };
    }
    if (t < ch.nextPollAt) {
      return { ok: true, status: 'pending', mode: 'device-flow', nextPollInMs: ch.nextPollAt - t };
    }

    ch.polling = true;
    let tok;
    let verified;
    try {
      tok = await pollDeviceToken({
        clientId: ch.clientId,
        deviceCode: ch.deviceCode,
        fetchImpl,
      });
      if (tok.status === 'pending') {
        ch.nextPollAt = now() + ch.intervalSec * 1000;
        return { ok: true, status: 'pending', mode: 'device-flow', nextPollInMs: ch.intervalSec * 1000 };
      }
      if (tok.status === 'slow_down') {
        ch.intervalSec = Math.max(ch.intervalSec + 5, tok.interval || 10);
        ch.nextPollAt = now() + ch.intervalSec * 1000;
        return { ok: true, status: 'pending', mode: 'device-flow', intervalSec: ch.intervalSec, nextPollInMs: ch.intervalSec * 1000 };
      }
      if (tok.status !== 'authorized') {
        ch.deviceCode = '';
        challenges.delete(id);
        return {
          ok: false,
          status: tok.status || 'error',
          reason: tok.reason || tok.status || 'error',
          error: tok.error || 'GitHub authorization failed.',
        };
      }

      const accessToken = tok.accessToken;
      tok.accessToken = '';
      ch.deviceCode = '';

      verified = await verifyAuthorizedGitHubTarget({
        accessToken,
        remoteUrl: ch.target.remoteUrl || '',
        createPrivate: ch.target.mode === 'create',
        repoName: ch.target.repoName || DEFAULT_SYNC_REPO,
        allowOrg: ch.allowOrg,
        fetchImpl,
      });
      if (verified.ok && typeof credentialStoreImpl === 'function') {
        try {
          credentialStoreImpl({ remoteUrl: verified.remoteUrl, accessToken, env });
        } catch {
          // best-effort OS credential store; never block or log token
        }
      }
    } finally {
      ch.polling = false;
    }

    if (!verified?.ok) {
      challenges.delete(id);
      return { ok: false, status: 'rejected', reason: verified?.reason || 'verification-failed', error: verified?.error || 'Repository verification failed.' };
    }

    const fullVerification = {
      ...verified,
      authMethod: 'github-device-flow',
      verifiedAt: new Date(now()).toISOString(),
      syncRole: ch.syncRole,
      branch: ch.branch,
    };
    ch.status = 'verified';
    ch.verification = fullVerification;
    ch.expiresAt = now() + VERIFIED_TTL_MS;
    return {
      ok: true,
      status: 'verified',
      mode: 'device-flow',
      verification: { ...fullVerification },
    };
  }

  function confirmGhFallback(challengeId, confirmCode) {
    const id = String(challengeId || '').trim();
    const ch = challenges.get(id);
    if (!ch || ch.mode !== 'gh-confirm') {
      return { ok: false, status: 'expired', reason: 'challenge-not-found', error: 'Confirmation challenge not found or expired.' };
    }
    if (now() > ch.expiresAt) {
      challenges.delete(id);
      return { ok: false, status: 'expired', reason: 'expired_token', error: 'Confirmation code expired. Start verification again.' };
    }
    if (!codesMatch(confirmCode, ch.userCode)) {
      ch.attempts = (ch.attempts || 0) + 1;
      if (ch.attempts >= 5) {
        challenges.delete(id);
        return {
          ok: false,
          status: 'locked',
          reason: 'too-many-attempts',
          error: 'Too many invalid confirmation codes. Start verification again.',
        };
      }
      return { ok: false, status: 'mismatch', reason: 'invalid-confirm-code', error: 'Confirmation code does not match.' };
    }
    ch.status = 'verified';
    ch.expiresAt = now() + VERIFIED_TTL_MS;
    return {
      ok: true,
      status: 'verified',
      mode: 'gh-confirm',
      verification: { ...ch.verification },
    };
  }

  function consumeVerified(challengeId) {
    const id = String(challengeId || '').trim();
    const ch = challenges.get(id);
    if (!ch || ch.status !== 'verified' || !ch.verification) return null;
    if (now() > ch.expiresAt) {
      challenges.delete(id);
      return null;
    }
    const v = { ...ch.verification };
    challenges.delete(id);
    return v;
  }

  function cancel(challengeId) {
    const id = String(challengeId || '').trim();
    const ch = challenges.get(id);
    if (ch) ch.deviceCode = '';
    challenges.delete(id);
    return { ok: true, cancelled: true };
  }

  return {
    start,
    poll,
    confirmGhFallback,
    consumeVerified,
    cancel,
    _size: () => challenges.size,
  };
}
