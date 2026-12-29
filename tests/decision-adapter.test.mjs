// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent

import assert from 'node:assert/strict';
import test from 'node:test';
import { createDecisionAdapter, validateDecisionEndpoint } from '../lib/dispatch-hub/decision-adapter.mjs';

test('validateDecisionEndpoint allows loopback/HTTPS and rejects unsafe URLs', () => {
  assert.equal(validateDecisionEndpoint('http://127.0.0.1:11434/api/chat').ok, true);
  assert.equal(validateDecisionEndpoint('https://api.example.com/v1/systemone').ok, true);
  assert.equal(validateDecisionEndpoint('http://public.example.com/v1').ok, false);
  assert.equal(validateDecisionEndpoint('file:///etc/passwd').ok, false);
  assert.equal(validateDecisionEndpoint('https://user:pass@api.example.com/v1').ok, false);
  assert.equal(validateDecisionEndpoint('https://169.254.169.254/latest/meta-data').ok, false);
  assert.equal(validateDecisionEndpoint('https://api.example.com/v1?k=1').ok, false);
});

test('hotPath strictly NEVER invokes Tier 1a CLI even when available', async () => {
  let cliCalls = 0;
  const adapter = createDecisionAdapter({
    config: { provider: 'auto' },
    cliRunner: async () => {
      cliCalls += 1;
      return '{"answers":{"rel":{"choice":"changes"}}}';
    },
  });
  const hot = await adapter.decide({
    task: 'thought-check',
    state: { text: 'refactor memory sync module' },
    questions: { rel: { type: 'choice', criteria: { new: '', chatter: '' } } },
    hotPath: true,
  });
  assert.equal(hot.tier, 'tier0');
  assert.equal(hot.provider, 'local-rules');
  assert.equal(cliCalls, 0);

  const cold = await adapter.decide({
    task: 'triage',
    state: { text: 'refactor memory sync module' },
    questions: { rel: { type: 'choice', criteria: { changes: '', new: '' } } },
    hotPath: false,
  });
  assert.equal(cold.tier, 'tier1a');
  assert.equal(cliCalls, 1);
});

test('Tier 1b HTTP adapter supports systemone/ollama/openai-compat, redacts secrets, and trips circuit breaker after 2 failures', async () => {
  let seenBody = '';
  let callCount = 0;
  let nowMs = 10_000;
  const adapter = createDecisionAdapter({
    config: {
      provider: 'auto',
      protocol: 'systemone',
      endpoint: 'http://127.0.0.1:18888',
      circuitCooldownSec: 120,
    },
    fetchImpl: async (_url, opts) => {
      callCount += 1;
      seenBody = String(opts.body || '');
      if (callCount === 1) {
        return { ok: true, json: async () => ({ answers: { rel: { choice: 'restates' } } }) };
      }
      return { ok: false, status: 503, json: async () => ({}) };
    },
    cliDetect: () => ({ available: false }),
    now: () => nowMs,
  });

  const fakeSecret = 'sk-' + '1234567890'.repeat(3);
  const okRes = await adapter.decide({
    task: 'triage',
    state: { text: `secret ${fakeSecret}` },
    questions: { rel: { type: 'choice', criteria: { restates: '', new: '' } } },
    hotPath: true,
  });
  assert.equal(okRes.tier, 'tier1b');
  assert.equal(okRes.answers.rel.choice, 'restates');
  assert.ok(!seenBody.includes(fakeSecret), 'secret must be scrubbed before HTTP call');

  // 2 consecutive 503s trip circuit breaker -> 4th call skips HTTP entirely
  await adapter.decide({ task: 'triage', state: { text: 'a' }, questions: { rel: { type: 'choice', criteria: { new: '' } } }, hotPath: true });
  await adapter.decide({ task: 'triage', state: { text: 'b' }, questions: { rel: { type: 'choice', criteria: { new: '' } } }, hotPath: true });
  assert.equal(adapter.getStatus().degraded, true);
  assert.equal(callCount, 3);

  const tripped = await adapter.decide({ task: 'triage', state: { text: 'c' }, questions: { rel: { type: 'choice', criteria: { new: '' } } }, hotPath: true });
  assert.equal(tripped.fallbackReason, 'http-circuit-open');
  assert.equal(callCount, 3, 'HTTP must not be called while circuit is open');
});

test('Tier 1b HTTP sets redirect error and omits Bearer token on plaintext private LAN HTTP', async () => {
  let seenInit = null;
  const adapter = createDecisionAdapter({
    config: {
      provider: 'http',
      protocol: 'systemone',
      endpoint: 'http://192.168.1.50:8080',
      apiKeyEnv: 'TEST_DECISION_TOKEN',
    },
    env: { TEST_DECISION_TOKEN: 'lan-secret-value' },
    fetchImpl: async (_url, init) => {
      seenInit = init;
      return { ok: true, json: async () => ({ answers: { rel: { choice: 'new' } } }) };
    },
  });
  await adapter.decide({ task: 'triage', state: { text: 'hello' }, questions: { rel: { type: 'choice', criteria: { new: '' } } }, hotPath: true });
  assert.equal(seenInit.redirect, 'error');
  assert.equal(seenInit.headers.Authorization, undefined);
});
