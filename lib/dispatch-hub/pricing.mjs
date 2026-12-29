// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Model token pricing table, optional local override, and fleet savings estimator.

import fs from 'node:fs';
import path from 'node:path';

export const DEFAULT_USD_TO_CNY = 7.2;

export const BUILTIN_PRICES = [
  { pattern: 'gemini.*helium', price: { input: 0.20, cacheRead: 0.02, output: 1.20 } },
  { pattern: 'gemini-4-hydrogen|gemini-2\\.5-pro|gemini-3-pro|gemini.*pro', price: { input: 1.25, cacheRead: 0.125, output: 10.0 } },
  { pattern: 'gemini-4-neon|gemini-4-carbon|gemini.*flash(?!.*lite)', price: { input: 0.30, cacheRead: 0.03, output: 2.50 } },
  { pattern: 'gemini-4-argon|flash[_-]?lite', price: { input: 0.10, cacheRead: 0.01, output: 0.40 } },
  { pattern: 'claude.*opus', price: { input: 15.0, cacheRead: 1.50, output: 75.0 } },
  { pattern: 'claude.*sonnet', price: { input: 3.0, cacheRead: 0.30, output: 15.0 } },
  { pattern: 'claude.*haiku', price: { input: 0.80, cacheRead: 0.08, output: 4.0 } },
  { pattern: 'gpt[-\\s]*[56].*(?:mini|nano)', price: { input: 0.25, cacheRead: 0.025, output: 2.00 } },
  { pattern: 'gpt[-\\s]*[56]|codex', price: { input: 1.25, cacheRead: 0.125, output: 10.0 } },
  { pattern: '4o-mini|o[34]-mini', price: { input: 0.15, cacheRead: 0.075, output: 0.60 } },
  { pattern: '(?:^|[\\s/_-])o[134](?:$|[\\s/_-])', price: { input: 2.00, cacheRead: 0.50, output: 8.00 } },
  { pattern: 'gpt-4o', price: { input: 2.50, cacheRead: 1.25, output: 10.0 } },
  { pattern: 'deepseek.*(?:r1|reasoner)', price: { input: 0.55, cacheRead: 0.14, output: 2.19 } },
  { pattern: 'deepseek', price: { input: 0.27, cacheRead: 0.07, output: 1.10 } },
  { pattern: 'qwen.*max', price: { input: 1.60, cacheRead: 0.40, output: 6.40 } },
  { pattern: 'qwen', price: { input: 0.40, cacheRead: 0.10, output: 1.20 } },
  { pattern: 'glm', price: { input: 0.50, cacheRead: 0.10, output: 2.00 } },
];

export const FALLBACK_PRICE = { input: 1.0, cacheRead: 0.10, output: 4.0 };

const COMPILED_BUILTIN = BUILTIN_PRICES.map((entry) => ({
  re: new RegExp(entry.pattern, 'i'),
  price: entry.price,
}));

const CACHE_TTL_MS = 10_000;
const cfgCache = new Map();

function sanitizePrice(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const input = Number(raw.input);
  const cacheRead = raw.cacheRead == null ? (Number.isFinite(input) ? input * 0.1 : NaN) : Number(raw.cacheRead);
  const output = Number(raw.output);
  if (!Number.isFinite(input) || input < 0 || !Number.isFinite(cacheRead) || cacheRead < 0 || !Number.isFinite(output) || output < 0) {
    return null;
  }
  return { input, cacheRead, output };
}

export function loadPricingConfig(home) {
  const defaultCfg = { usdToCny: DEFAULT_USD_TO_CNY, custom: [] };
  if (!home || typeof home !== 'string') return defaultCfg;

  const file = path.join(home, 'token-pricing.json');
  const now = Date.now();
  const cached = cfgCache.get(file);
  if (cached && now - cached.checkedAt < CACHE_TTL_MS) {
    return cached.cfg;
  }

  let st;
  try {
    st = fs.statSync(file);
  } catch {
    cfgCache.set(file, { checkedAt: now, mtimeMs: -1, size: -1, cfg: defaultCfg });
    return defaultCfg;
  }

  if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
    cached.checkedAt = now;
    return cached.cfg;
  }

  let cfg = defaultCfg;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed === 'object') {
      const rate = Number(parsed.usdToCny);
      const usdToCny = Number.isFinite(rate) && rate > 0 ? rate : DEFAULT_USD_TO_CNY;
      const custom = [];
      if (parsed.models && typeof parsed.models === 'object') {
        for (const [pat, rawPrice] of Object.entries(parsed.models)) {
          const price = sanitizePrice(rawPrice);
          if (!price || !pat) continue;
          try {
            custom.push({ re: new RegExp(pat, 'i'), pattern: pat, price });
          } catch {
            // ignore invalid regex pattern in user override
          }
        }
      }
      cfg = { usdToCny, custom };
    }
  } catch {
    cfg = defaultCfg;
  }

  cfgCache.set(file, { checkedAt: now, mtimeMs: st.mtimeMs, size: st.size, cfg });
  return cfg;
}

export function resolveModelPrice(model = '', cfg = null) {
  const name = String(model || '').trim();
  if (name) {
    const custom = cfg?.custom;
    if (Array.isArray(custom)) {
      for (const entry of custom) {
        if (entry.re.test(name)) return entry.price;
      }
    }
    for (const entry of COMPILED_BUILTIN) {
      if (entry.re.test(name)) return entry.price;
    }
  }
  return FALLBACK_PRICE;
}

export function estimateCostUsd({ model = '', input = 0, cacheRead = 0, output = 0 } = {}, cfg = null) {
  const price = resolveModelPrice(model, cfg);
  const inTok = Math.max(0, Number(input) || 0);
  const crTok = Math.max(0, Number(cacheRead) || 0);
  const outTok = Math.max(0, Number(output) || 0);
  return (inTok * price.input + crTok * price.cacheRead + outTok * price.output) / 1_000_000;
}

export function estimateModelsCostUsd(modelsMap, cfg = null, fallback = null) {
  const entries = modelsMap && typeof modelsMap === 'object' ? Object.entries(modelsMap) : [];
  if (!entries.length) {
    return fallback ? estimateCostUsd(fallback, cfg) : 0;
  }
  let sum = 0;
  for (const [model, usage] of entries) {
    if (!usage || typeof usage !== 'object') continue;
    sum += estimateCostUsd({
      model,
      input: usage.input,
      cacheRead: usage.cacheRead,
      output: usage.output,
    }, cfg);
  }
  return sum;
}

export function estimateModelSavings({ fleet = [], mainModel = '', totalCostUsd = 0 } = {}, cfg = null) {
  if (!Array.isArray(fleet) || fleet.length <= 1) return null;
  let baselineUsd = 0;
  for (const row of fleet) {
    if (!row) continue;
    const modelForBaseline = row.isMain ? (row.model || mainModel) : mainModel;
    baselineUsd += estimateCostUsd({
      model: modelForBaseline,
      input: row.input,
      cacheRead: row.cacheRead,
      output: row.output,
    }, cfg);
  }
  if (baselineUsd <= 0) return null;
  const savedUsd = baselineUsd - (Number(totalCostUsd) || 0);
  if (savedUsd <= 0) return null;
  const savedPct = Math.round((savedUsd / baselineUsd) * 100);
  if (savedPct < 3) return null;
  return { savedUsd, savedPct };
}
