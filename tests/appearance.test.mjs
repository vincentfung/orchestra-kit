// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_APPEARANCE,
  MAX_CUSTOM_CSS_BYTES,
  customCssPath,
  loadAppearance,
  normalizeAppearance,
  sanitizeCustomCss,
  saveAppearance,
} from '../lib/dispatch-hub/appearance.mjs';

test('normalizeAppearance enforces allowlists and clamps beamSpeed', () => {
  const n = normalizeAppearance({
    beamEnabled: false,
    beamStyle: 'invalid-style',
    beamPalette: 'neon',
    beamSpeed: 9.5,
    currency: 'EUR',
    reducedMotion: 'reduce',
    customCssEnabled: true,
  });
  assert.equal(n.beamEnabled, false);
  assert.equal(n.beamStyle, 'sweep');
  assert.equal(n.beamPalette, 'neon');
  assert.equal(n.beamSpeed, 2.0);
  assert.equal(n.currency, 'CNY');
  assert.equal(n.reducedMotion, 'reduce');
  assert.equal(n.customCssEnabled, true);
  assert.equal(normalizeAppearance({ beamSpeed: 0.1 }).beamSpeed, 0.4);
});

test('sanitizeCustomCss strips @import, external url(), and </style tags and caps size', () => {
  const dirty = [
    '@import url("https://evil.example/a.css");',
    '@import"https://evil.example/nospace.css?a=1;b=2";',
    '@import/*x*/"https://evil.example/comment.css";',
    '@\\69 mport url("https://evil.example/esc.css");',
    '.x { background: url(https://evil.example/bg.png); }',
    '.f { background: url(blob:https://evil.example/b); }',
    '.p { background: url("https://evil.example/a(1).png"); }',
    '.d { background: url(data:image/svg+xml,<svg></svg>); }',
    '.s { background: image-set(url("https://evil.example/x.png") 1x); }',
    '.y { background: url(javascript:alert(1)); }',
    '</style><script>alert(1)</script>',
    '.ok { color: red; }',
  ].join('\n');
  const res = sanitizeCustomCss(dirty);
  assert.ok(res.strippedCount >= 11, `expected >=11 stripped, got ${res.strippedCount}`);
  assert.ok(!/@import/i.test(res.css));
  assert.ok(!/@\\69/i.test(res.css));
  assert.ok(!/https?:/i.test(res.css));
  assert.ok(!/data:/i.test(res.css));
  assert.ok(!/image-set/i.test(res.css));
  assert.ok(!/javascript:/i.test(res.css));
  assert.ok(!/<\/style/i.test(res.css));
  assert.ok(!res.css.includes(').png'));
  assert.ok(res.css.includes('.ok { color: red; }'));

  // Multi-byte UTF-8 truncation must not split characters into U+FFFD
  const multi = '中'.repeat(MAX_CUSTOM_CSS_BYTES);
  const capped = sanitizeCustomCss(multi);
  assert.equal(capped.truncated, true);
  assert.ok(capped.bytes <= MAX_CUSTOM_CSS_BYTES);
  assert.ok(!capped.css.includes('\uFFFD'));
});

test('saveAppearance round-trips, resets, and detects custom.css rev changes', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ok-appear-'));
  try {
    const init = loadAppearance(home);
    assert.deepEqual(init.config, DEFAULT_APPEARANCE);

    const saved = saveAppearance(home, { beamStyle: 'orbit', beamPalette: 'gemini', beamSpeed: 1.4, currency: 'USD', customCssEnabled: true });
    assert.equal(saved.config.beamStyle, 'orbit');
    assert.equal(saved.config.beamPalette, 'gemini');
    assert.equal(saved.config.beamSpeed, 1.4);
    assert.equal(saved.config.currency, 'USD');
    assert.equal(saved.config.customCssEnabled, true);

    const cssFile = customCssPath(home);
    fs.writeFileSync(cssFile, '.st-head { opacity: 0.99; }\n', 'utf8');
    // Force cache expiry by re-saving or using a newer timestamp
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(cssFile, future, future);
    const reloaded = saveAppearance(home, {});
    assert.equal(reloaded.customCssExists, true);
    assert.ok(reloaded.customCss.includes('.st-head'));
    assert.notEqual(reloaded.rev, saved.rev);

    const reset = saveAppearance(home, { reset: true });
    assert.deepEqual(reset.config, DEFAULT_APPEARANCE);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
