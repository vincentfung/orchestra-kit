// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_USD_TO_CNY,
  FALLBACK_PRICE,
  estimateCostUsd,
  estimateModelSavings,
  loadPricingConfig,
  resolveModelPrice,
} from '../lib/dispatch-hub/pricing.mjs';

test('resolveModelPrice matches major model families and falls back cleanly', () => {
  assert.equal(resolveModelPrice('gemini-4-hydrogen').input, 1.25);
  assert.equal(resolveModelPrice('gemini-4-neon').input, 0.30);
  assert.equal(resolveModelPrice('gemini-helium-high').input, 0.20);
  assert.equal(resolveModelPrice('gemini-helium-high').output, 1.20);
  assert.equal(resolveModelPrice('gemini-pro-helium-high').input, 0.20);
  assert.equal(resolveModelPrice('gemini-4-argon').input, 0.10);
  assert.equal(resolveModelPrice('claude-opus-4').output, 75.0);
  assert.equal(resolveModelPrice('claude-sonnet-4').input, 3.0);
  assert.equal(resolveModelPrice('claude-haiku-3.5').input, 0.80);
  assert.equal(resolveModelPrice('gpt-5.2-codex').input, 1.25);
  assert.equal(resolveModelPrice('gpt-5-mini').input, 0.25);
  assert.equal(resolveModelPrice('gpt-5-nano').input, 0.25);
  assert.equal(resolveModelPrice('o3').input, 2.00);
  assert.equal(resolveModelPrice('o3-mini').input, 0.15);
  assert.equal(resolveModelPrice('qwen-max').input, 1.60);
  assert.equal(resolveModelPrice('qwen-plus').input, 0.40);
  assert.equal(resolveModelPrice('deepseek-r1').input, 0.55);
  assert.equal(resolveModelPrice('deepseek-chat').input, 0.27);
  assert.equal(resolveModelPrice('glm-4.5').input, 0.50);
  assert.deepEqual(resolveModelPrice('unknown-model-xyz'), FALLBACK_PRICE);
});

test('loadPricingConfig loads user token-pricing.json overrides', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-price-'));
  try {
    fs.writeFileSync(path.join(dir, 'token-pricing.json'), JSON.stringify({
      usdToCny: 7.5,
      models: { 'my-custom': { input: 2.0, cacheRead: 0.2, output: 8.0 } },
    }));
    const cfg = loadPricingConfig(dir);
    assert.equal(cfg.usdToCny, 7.5);
    assert.deepEqual(resolveModelPrice('my-custom-v1', cfg), { input: 2.0, cacheRead: 0.2, output: 8.0 });
    const cost = estimateCostUsd({ model: 'my-custom-v1', input: 500_000, cacheRead: 1_000_000, output: 250_000 }, cfg);
    assert.equal(Number(cost.toFixed(4)), 3.2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('estimateModelSavings reports savings when subagents run on cheaper tiers', () => {
  assert.equal(DEFAULT_USD_TO_CNY, 7.2);
  const mainModel = 'claude-opus-4';
  const subCost = estimateCostUsd({ model: 'claude-haiku-3.5', input: 1_000_000, cacheRead: 0, output: 100_000 });
  const mainCost = estimateCostUsd({ model: mainModel, input: 100_000, cacheRead: 0, output: 10_000 });
  const res = estimateModelSavings({
    mainModel,
    totalCostUsd: mainCost + subCost,
    fleet: [
      { id: '__director__', isMain: true, model: mainModel, input: 100_000, cacheRead: 0, output: 10_000 },
      { id: 'b1', isMain: false, model: 'claude-haiku-3.5', input: 1_000_000, cacheRead: 0, output: 100_000 },
    ],
  });
  assert.ok(res && res.savedPct > 50);
  assert.equal(estimateModelSavings({ mainModel, totalCostUsd: mainCost, fleet: [{ isMain: true }] }), null);
});
