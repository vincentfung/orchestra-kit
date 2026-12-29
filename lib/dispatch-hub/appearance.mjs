// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Panel appearance preferences and sanitized custom.css hot-reload loader.

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const BEAM_STYLES = ['sweep', 'pulse-inner', 'orbit'];
export const BEAM_PALETTES = ['aurora', 'gemini', 'vivid', 'neon', 'theme', 'quota'];
export const CURRENCIES = ['CNY', 'USD'];
export const REDUCED_MOTIONS = ['auto', 'reduce'];
export const MAX_CUSTOM_CSS_BYTES = 128 * 1024;

export const DEFAULT_APPEARANCE = Object.freeze({
  beamEnabled: true,
  beamStyle: 'sweep',
  beamPalette: 'aurora',
  beamSpeed: 1.0,
  currency: 'CNY',
  reducedMotion: 'auto',
  customCssEnabled: false,
});

const STYLE_SET = new Set(BEAM_STYLES);
const PALETTE_SET = new Set(BEAM_PALETTES);
const CURRENCY_SET = new Set(CURRENCIES);
const MOTION_SET = new Set(REDUCED_MOTIONS);

const CACHE_TTL_MS = 3000;
const stateCache = new Map();

export function appearancePath(home) {
  return path.join(home, 'appearance.json');
}

export function customCssPath(home) {
  return path.join(home, 'custom.css');
}

export function normalizeAppearance(raw, base = DEFAULT_APPEARANCE) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fallback = base && typeof base === 'object' ? base : DEFAULT_APPEARANCE;

  const beamEnabled = typeof src.beamEnabled === 'boolean'
    ? src.beamEnabled
    : Boolean(fallback.beamEnabled);
  const beamStyle = STYLE_SET.has(src.beamStyle)
    ? src.beamStyle
    : (STYLE_SET.has(fallback.beamStyle) ? fallback.beamStyle : DEFAULT_APPEARANCE.beamStyle);
  const beamPalette = PALETTE_SET.has(src.beamPalette)
    ? src.beamPalette
    : (PALETTE_SET.has(fallback.beamPalette) ? fallback.beamPalette : DEFAULT_APPEARANCE.beamPalette);

  let beamSpeed = fallback.beamSpeed;
  if (src.beamSpeed !== undefined && src.beamSpeed !== null && src.beamSpeed !== '') {
    const n = Number(src.beamSpeed);
    if (Number.isFinite(n)) {
      beamSpeed = Math.round(Math.min(2.0, Math.max(0.4, n)) * 10) / 10;
    }
  } else if (!Number.isFinite(beamSpeed)) {
    beamSpeed = DEFAULT_APPEARANCE.beamSpeed;
  } else {
    beamSpeed = Math.round(Math.min(2.0, Math.max(0.4, beamSpeed)) * 10) / 10;
  }

  const currency = CURRENCY_SET.has(src.currency)
    ? src.currency
    : (CURRENCY_SET.has(fallback.currency) ? fallback.currency : DEFAULT_APPEARANCE.currency);
  const reducedMotion = MOTION_SET.has(src.reducedMotion)
    ? src.reducedMotion
    : (MOTION_SET.has(fallback.reducedMotion) ? fallback.reducedMotion : DEFAULT_APPEARANCE.reducedMotion);
  const customCssEnabled = typeof src.customCssEnabled === 'boolean'
    ? src.customCssEnabled
    : Boolean(fallback.customCssEnabled);

  return {
    beamEnabled,
    beamStyle,
    beamPalette,
    beamSpeed,
    currency,
    reducedMotion,
    customCssEnabled,
  };
}

function decodeCssEscapes(input) {
  return String(input || '').replace(/\\([0-9a-fA-F]{1,6})\s?|\\(.)/g, (_m, hex, ch) => {
    if (hex) {
      const code = parseInt(hex, 16);
      if (Number.isFinite(code) && code >= 0 && code <= 0x10ffff) {
        try { return String.fromCodePoint(code); } catch { return ''; }
      }
      return '';
    }
    return ch || '';
  });
}

function truncateUtf8Safe(str, maxBytes) {
  const buf = Buffer.from(str, 'utf8');
  if (buf.length <= maxBytes) return { css: str, truncated: false, bytes: buf.length };
  let end = maxBytes;
  // Never slice inside a UTF-8 multi-byte continuation sequence (0b10xxxxxx).
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  // Check whether the leading byte at end starts a sequence longer than remaining bytes.
  if (end > 0) {
    const lead = buf[end - 1];
    let need = 0;
    if ((lead & 0xe0) === 0xc0) need = 2;
    else if ((lead & 0xf0) === 0xe0) need = 3;
    else if ((lead & 0xf8) === 0xf0) need = 4;
    if (need > 0) {
      end -= 1;
    } else if (end >= 2 && (buf[end - 1] & 0xc0) === 0x80) {
      let start = end - 1;
      while (start > 0 && (buf[start] & 0xc0) === 0x80) start -= 1;
      const sLead = buf[start];
      const sNeed = (sLead & 0xe0) === 0xc0 ? 2 : (sLead & 0xf0) === 0xe0 ? 3 : (sLead & 0xf8) === 0xf0 ? 4 : 1;
      if (end - start < sNeed) end = start;
    }
  }
  const sliced = buf.subarray(0, Math.max(0, end));
  return { css: sliced.toString('utf8'), truncated: true, bytes: sliced.length };
}

function findBalancedClose(src, openIdx) {
  let depth = 0;
  let quote = '';
  for (let i = openIdx; i < src.length; i += 1) {
    const ch = src[i];
    if (quote) {
      if (ch === '\\') { i += 1; continue; }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === '\\') { i += 1; continue; }
    if (ch === '(') depth += 1;
    else if (ch === ')') {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return src.length - 1;
}

function isUnsafeUrlPayload(innerRaw) {
  const unquoted = String(innerRaw || '').trim().replace(/^['"]|['"]$/g, '').trim();
  const decoded = decodeCssEscapes(unquoted).replace(/[\s\0-\x1f]+/g, '').toLowerCase();
  return /^(?:https?:|\/\/|javascript:|data:|vbscript:|ftp:|file:|blob:)/.test(decoded);
}

function stripAtImports(src) {
  let out = '';
  let i = 0;
  let count = 0;
  const len = src.length;
  while (i < len) {
    if (src[i] === '@') {
      let j = i + 1;
      let kwRaw = '';
      while (j < len && /[a-zA-Z0-9_\\-]/.test(src[j])) {
        if (src[j] === '\\' && j + 1 < len) {
          let k = j + 1;
          while (k < len && k < j + 7 && /[0-9a-fA-F]/.test(src[k])) k += 1;
          if (k > j + 1) {
            if (k < len && /\s/.test(src[k])) k += 1;
            kwRaw += src.slice(j, k);
            j = k;
            continue;
          }
          kwRaw += src.slice(j, j + 2);
          j += 2;
          continue;
        }
        kwRaw += src[j];
        j += 1;
      }
      const kw = decodeCssEscapes(kwRaw).toLowerCase();
      let nextIdx = j;
      let sawComment = false;
      while (nextIdx < len) {
        if (/\s/.test(src[nextIdx])) { nextIdx += 1; continue; }
        if (src[nextIdx] === '/' && src[nextIdx + 1] === '*') {
          sawComment = true;
          const endC = src.indexOf('*/', nextIdx + 2);
          nextIdx = endC === -1 ? len : endC + 2;
          continue;
        }
        break;
      }
      const next = src[nextIdx] || '';
      if (kw === 'import' && (nextIdx > j || sawComment || next === '' || /["'(\\]/.test(next))) {
        count += 1;
        let quote = '';
        let depth = 0;
        let k = j;
        while (k < len) {
          const ch = src[k];
          if (quote) {
            if (ch === '\\') { k += 2; continue; }
            if (ch === quote) quote = '';
            k += 1;
            continue;
          }
          if (ch === '"' || ch === "'") { quote = ch; k += 1; continue; }
          if (ch === '\\') { k += 2; continue; }
          if (ch === '(') { depth += 1; k += 1; continue; }
          if (ch === ')') { if (depth > 0) depth -= 1; k += 1; continue; }
          if (depth === 0 && (ch === ';' || ch === '\n')) {
            if (ch === ';') k += 1;
            break;
          }
          k += 1;
        }
        i = k;
        continue;
      }
    }
    out += src[i];
    i += 1;
  }
  return { css: out, count };
}

function stripUnsafeFunctions(src) {
  let out = '';
  let i = 0;
  let count = 0;
  const len = src.length;
  while (i < len) {
    const ch = src[i];
    if (/[a-zA-Z\\-]/.test(ch)) {
      let j = i;
      let tokRaw = '';
      while (j < len && /[a-zA-Z0-9_\\-]/.test(src[j])) {
        if (src[j] === '\\' && j + 1 < len) {
          let k = j + 1;
          while (k < len && k < j + 7 && /[0-9a-fA-F]/.test(src[k])) k += 1;
          if (k > j + 1) {
            if (k < len && /\s/.test(src[k])) k += 1;
            tokRaw += src.slice(j, k);
            j = k;
            continue;
          }
          tokRaw += src.slice(j, j + 2);
          j += 2;
          continue;
        }
        tokRaw += src[j];
        j += 1;
      }
      if (src[j] === '(') {
        const fn = decodeCssEscapes(tokRaw).toLowerCase();
        const closeIdx = findBalancedClose(src, j);
        const inner = src.slice(j + 1, closeIdx);
        const hasEscapeInName = tokRaw.includes('\\');
        if (fn === 'url' && (hasEscapeInName || isUnsafeUrlPayload(inner))) {
          count += 1;
          out += 'none';
          i = closeIdx + 1;
          continue;
        }
        if ((fn === 'image-set' || fn === '-webkit-image-set')) {
          const innerCheck = decodeCssEscapes(inner).toLowerCase();
          if (
            hasEscapeInName
            || /https?:|\/\/|javascript:|data:|vbscript:/.test(innerCheck)
            || /['"]/.test(inner)
          ) {
            count += 1;
            out += 'none';
            i = closeIdx + 1;
            continue;
          }
        }
        if (fn === 'expression') {
          count += 1;
          out += 'none';
          i = closeIdx + 1;
          continue;
        }
        out += src.slice(i, j + 1);
        i = j + 1;
        continue;
      }
      out += src.slice(i, j);
      i = j;
      continue;
    }
    out += ch;
    i += 1;
  }
  return { css: out, count };
}

export function sanitizeCustomCss(raw = '') {
  const safeTrunc = truncateUtf8Safe(String(raw ?? ''), MAX_CUSTOM_CSS_BYTES);
  let css = safeTrunc.css;
  const { truncated, bytes } = safeTrunc;

  let strippedCount = 0;
  css = css.replace(/<\/style/gi, () => {
    strippedCount += 1;
    return '';
  });

  const imp = stripAtImports(css);
  css = imp.css;
  strippedCount += imp.count;

  const fns = stripUnsafeFunctions(css);
  css = fns.css;
  strippedCount += fns.count;

  return { css, strippedCount, truncated, bytes };
}

function statKey(file) {
  try {
    const st = fs.statSync(file);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size, key: `${st.mtimeMs}:${st.size}` };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, key: 'missing' };
  }
}

export function loadAppearance(home) {
  const cfgFile = home ? appearancePath(home) : '';
  const cssFile = home ? customCssPath(home) : '';
  const now = Date.now();

  if (!home || typeof home !== 'string') {
    const config = { ...DEFAULT_APPEARANCE };
    const rev = createHash('sha256').update(JSON.stringify(config)).digest('hex').slice(0, 12);
    return {
      config,
      customCss: '',
      customCssExists: false,
      customCssRev: 'none',
      strippedCount: 0,
      truncated: false,
      cssPath: cssFile,
      configPath: cfgFile,
      rev,
    };
  }

  const cached = stateCache.get(home);
  const cfgStat = statKey(cfgFile);
  const cssStat = statKey(cssFile);
  if (
    cached
    && now - cached.checkedAt < CACHE_TTL_MS
    && cached.cfgKey === cfgStat.key
    && cached.cssKey === cssStat.key
  ) {
    return cached.value;
  }

  let config = { ...DEFAULT_APPEARANCE };
  if (cfgStat.exists) {
    try {
      const parsed = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      config = normalizeAppearance(parsed, DEFAULT_APPEARANCE);
    } catch {
      config = { ...DEFAULT_APPEARANCE };
    }
  }

  let customCss = '';
  let strippedCount = 0;
  let truncated = false;
  let customCssRev = 'none';
  if (cssStat.exists) {
    try {
      const rawCss = fs.readFileSync(cssFile, 'utf8');
      const cleaned = sanitizeCustomCss(rawCss);
      customCss = cleaned.css;
      strippedCount = cleaned.strippedCount;
      truncated = cleaned.truncated;
      customCssRev = createHash('sha256')
        .update(`${cssStat.key}\n${cleaned.css}`)
        .digest('hex')
        .slice(0, 12);
    } catch {
      customCss = '';
      customCssRev = 'error';
    }
  }

  const rev = createHash('sha256')
    .update(`${JSON.stringify(config)}|${customCssRev}|${strippedCount}|${truncated ? 1 : 0}`)
    .digest('hex')
    .slice(0, 12);

  const value = {
    config,
    customCss,
    customCssExists: cssStat.exists,
    customCssRev,
    strippedCount,
    truncated,
    cssPath: cssFile,
    configPath: cfgFile,
    rev,
  };

  stateCache.set(home, {
    checkedAt: now,
    cfgKey: cfgStat.key,
    cssKey: cssStat.key,
    value,
  });

  return value;
}

export function saveAppearance(home, patch = {}) {
  const cfgFile = appearancePath(home);
  stateCache.delete(home);
  const current = loadAppearance(home).config;
  const next = patch && patch.reset === true
    ? { ...DEFAULT_APPEARANCE }
    : normalizeAppearance(patch, current);

  fs.mkdirSync(path.dirname(cfgFile), { recursive: true });
  const tmpFile = `${cfgFile}.tmp.${process.pid}.${Date.now()}`;
  try {
    fs.writeFileSync(tmpFile, `${JSON.stringify(next, null, 2)}\n`, 'utf8');
    fs.renameSync(tmpFile, cfgFile);
  } catch (err) {
    try { fs.unlinkSync(tmpFile); } catch {}
    throw err;
  }
  stateCache.delete(home);
  return loadAppearance(home);
}
