import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import {
  ICON_CATEGORIES,
  ICON_NAMES,
  ICON_RULES,
  ICONS,
  MEMORY_CATEGORY_COLORS,
  categoryIconName,
  isExternalBot,
  isValidIconName,
  renderSpriteSvg,
  resolveIconName,
  roleIconName,
  statCardMeta,
  statusIconName,
  tierIconName,
} from '../lib/dispatch-hub/icons.mjs';
import { createHub } from '../lib/dispatch-hub/hub.mjs';
import { injectPanelTemplate, startServer } from '../lib/dispatch-hub/server.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

let tmp;

before(() => {
  tmp = makeTempDir('icons-test-');
});

after(() => removeDir(tmp));

function rawHttpGet(port, pathname, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path: pathname, method: 'GET', headers }, (res) => {
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => { body += c; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

describe('Orchestra Dispatch 32-icon SVG registry (V1.0 + V1.1)', () => {
  test('declares exact category counts totaling 32 icons', () => {
    assert.equal(ICON_CATEGORIES.roles.length, 6);
    assert.equal(ICON_CATEGORIES.tiers.length, 4);
    assert.equal(ICON_CATEGORIES.statuses.length, 5);
    assert.equal(ICON_CATEGORIES.sections.length, 6);
    assert.equal(ICON_CATEGORIES.memoryTabs.length, 3);
    assert.equal(ICON_CATEGORIES.brand.length, 1);
    assert.equal(ICON_CATEGORIES.stats.length, 2);
    assert.equal(ICON_CATEGORIES.memoryCategories.length, 5);

    const flat = Object.values(ICON_CATEGORIES).flat();
    assert.equal(flat.length, 32);
    assert.equal(ICON_NAMES.length, 32);
    assert.deepEqual([...new Set(flat)].sort(), [...ICON_NAMES].sort());
  });

  test('renders CSP-clean inline SVG sprite snapshot with valid geometry and theme tokens only', () => {
    const sprite = renderSpriteSvg();
    assert.match(sprite, /^<svg id="st-icon-sprite"[^>]*class="st-sprite"[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"[^>]*aria-hidden="true"[^>]*>.*<\/svg>$/);
    assert.doesNotMatch(sprite, /\bstyle=/i);
    assert.doesNotMatch(sprite.replace('xmlns="http://www.w3.org/2000/svg"', ''), /https?:\/\/|url\(/i);
    assert.doesNotMatch(sprite, /#[0-9a-f]{3,8}/i, 'SVG symbols must use currentColor or var(--st-*) only');

    for (const name of ICON_NAMES) {
      const symbolRegex = new RegExp(
        `<symbol id="st-i-${name}" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1\\.5" stroke-linecap="round" stroke-linejoin="round">${ICONS[name].replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}</symbol>`,
      );
      assert.match(sprite, symbolRegex, `missing or malformed symbol snapshot for ${name}`);
    }

    // Specific V1.1 symbol snapshots
    assert.equal(ICONS['stat-total'], '<path d="M12 3 H4 L8.5 8 L4 13 H12"/>');
    assert.match(ICONS['stat-error'], /M8 2\.5 L14 13 H2 Z/);
    assert.equal(ICONS['status-running'], '<path d="M8 2.5 A5.5 5.5 0 1 1 2.5 8"/>');
    for (const catIcon of ICON_CATEGORIES.memoryCategories) {
      assert.ok(ICONS[catIcon].length > 10, `expected valid geometry for ${catIcon}`);
    }
    for (const tabIcon of ICON_CATEGORIES.memoryTabs) {
      assert.ok(ICONS[tabIcon].length > 10, `expected valid geometry for ${tabIcon}`);
    }
  });

  test('maps roles, external badge, tiers, statuses, and memory categories cleanly', () => {
    assert.equal(roleIconName({ role: 'Director' }), 'role-director');
    assert.equal(roleIconName({ role: 'team-skill-router' }), 'role-specialist');
    assert.equal(roleIconName({ role: 'team-reviewer-deep' }), 'role-reviewer');
    assert.equal(roleIconName({ role: 'team-liaison' }), 'role-liaison');
    assert.equal(roleIconName({ role: 'external', external: true }), 'role-external');
    assert.equal(roleIconName({ role: 'Worker', external: false }), 'role-worker');
    assert.equal(isExternalBot({ role: 'Worker', external: true }), true);
    assert.equal(isExternalBot({ role: 'Reviewer', external: false }), false);

    assert.equal(tierIconName('lite'), 'tier-lite');
    assert.equal(tierIconName('flash'), 'tier-fast');
    assert.equal(tierIconName('standard'), 'tier-standard');
    assert.equal(tierIconName('pro'), 'tier-strong');

    assert.equal(statusIconName('pending'), 'status-todo');
    assert.equal(statusIconName('running'), 'status-running');
    assert.equal(statusIconName('done'), 'status-done');
    assert.equal(statusIconName('failed'), 'status-failed');
    assert.equal(statusIconName('blocked'), 'status-skipped');

    assert.equal(categoryIconName('all'), 'cat-all');
    assert.equal(categoryIconName('user'), 'cat-user');
    assert.equal(categoryIconName('feedback'), 'cat-feedback');
    assert.equal(categoryIconName('project'), 'cat-project');
    assert.equal(categoryIconName('reference'), 'cat-reference');
    assert.equal(MEMORY_CATEGORY_COLORS.user, '#a78bfa');
    assert.equal(MEMORY_CATEGORY_COLORS.feedback, '#f59e0b');
    assert.equal(MEMORY_CATEGORY_COLORS.project, '#14b8a6');
    assert.equal(MEMORY_CATEGORY_COLORS.reference, '#60a5fa');
  });

  test('computes V1.1 statCard states (>0 accent/error vs =0 dimmed gray & non-spinning)', () => {
    const totalActive = statCardMeta('total', 900, '累计');
    assert.deepEqual(totalActive, {
      kind: 'total', value: 900, zero: false, icon: 'stat-total',
      spin: false, tone: 'neutral', ariaLabel: '累计 900',
    });
    const totalZero = statCardMeta('total', 0, '累计');
    assert.equal(totalZero.zero, true);
    assert.equal(totalZero.tone, 'zero');

    const runActive = statCardMeta('running', 3, '执行中');
    assert.deepEqual(runActive, {
      kind: 'running', value: 3, zero: false, icon: 'status-running',
      spin: true, tone: 'accent', ariaLabel: '执行中 3',
    });
    const runZero = statCardMeta('running', 0, '执行中');
    assert.equal(runZero.zero, true);
    assert.equal(runZero.spin, false);
    assert.equal(runZero.tone, 'zero');

    const errActive = statCardMeta('error', 13, '错误');
    assert.deepEqual(errActive, {
      kind: 'error', value: 13, zero: false, icon: 'stat-error',
      spin: false, tone: 'err', ariaLabel: '错误 13',
    });
    const errZero = statCardMeta('error', 0, '错误');
    assert.equal(errZero.zero, true);
    assert.equal(errZero.tone, 'zero');
    assert.equal(errZero.ariaLabel, '错误 0');
  });

  test('serves GET / with all 32 symbols, V1.1 statCard/categories/tabs CSS, Legend, narrow-pane safety, and strict CSP', async () => {
    const home = path.join(tmp, 'home');
    const hub = createHub({ homeDir: home, appDataDir: path.join(tmp, 'app'), sharedMemDir: path.join(tmp, 'mem') });
    const srv = await startServer({
      port: 0,
      token: 'tok-icons-test',
      hub,
      env: { ...process.env, ORCHESTRA_KIT_MEMORY_DIR: path.join(tmp, 'mem'), ORCHESTRA_KIT_HOME: home },
    });

    try {
      const res = await rawHttpGet(srv.port, '/?token=tok-icons-test', { Host: `127.0.0.1:${srv.port}` });
      assert.equal(res.status, 200);
      assert.equal(
        res.headers['content-security-policy'],
        "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'",
      );

      const html = res.body;
      // Zero legacy placeholder left behind
      assert.doesNotMatch(html, /<!--__ICON_SPRITE__-->/);
      assert.doesNotMatch(html, /__ICON_RULES__/);
      assert.match(html, /<svg id="st-icon-sprite"/);
      assert.match(html, /\.st-sprite\s*\{/);
      const spriteTagMatch = html.match(/<svg id="st-icon-sprite"[^>]*>/);
      assert.ok(spriteTagMatch, 'expected #st-icon-sprite opening tag');
      assert.doesNotMatch(spriteTagMatch[0], /\bstyle=/i);

      // All 32 symbols present in HTML
      for (const name of ICON_NAMES) {
        assert.ok(html.includes(`id="st-i-${name}"`), `rendered HTML missing symbol st-i-${name}`);
      }

      // CSP & DOM safety checks
      assert.doesNotMatch(html, /\b(?:innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\()/);

      // Light/dark themes, reduced motion, narrow-pane overflow rules
      assert.match(html, /color-scheme:\s*light dark/);
      assert.match(html, /@media \(prefers-reduced-motion:\s*reduce\)/);
      assert.match(html, /minmax\(0,\s*1fr\)/);
      assert.match(html, /text-overflow:\s*ellipsis/);

      // Collapsible legend default collapsed
      assert.match(html, /legend:\s*false/);
      assert.match(html, /section\('legend',\s*t\('legend'\)/);

      // V1.1 Stat cards, dual-theme memory categories & memory tabs
      assert.match(html, /function statCard\(/);
      assert.match(html, /\.st-stat\[data-zero="true"\]/);
      // Dark palette (Carbon Slate) & Light palette (Crisp Porcelain)
      assert.match(html, /html\[data-theme="dark"\]/);
      assert.match(html, /html\[data-theme="light"\]/);
      assert.match(html, /#c4b5fd/);
      assert.match(html, /#fcd34d/);
      assert.match(html, /#2dd4bf/);
      assert.match(html, /#60a5fa/);
      assert.match(html, /#7c3aed/);
      assert.match(html, /#0d9488/);
      for (const cat of ['all', 'user', 'feedback', 'project', 'reference']) {
        assert.ok(html.includes(`.st-pill[data-cat="${cat}"]`), `missing category chip CSS for ${cat}`);
      }
      assert.ok(html.includes('st-tab-badge'));
      assert.ok(html.includes('mem-session'));
      assert.ok(html.includes('mem-mine'));
      assert.ok(html.includes('mem-pending'));
    } finally {
      await srv.close();
    }
  });

  test('injectPanelTemplate preserves $ replacement patterns verbatim', () => {
    const out = injectPanelTemplate('<div><!--__ICON_SPRITE__-->|__VERSION__|__ICON_RULES__</div>', {
      version: '$1$$',
      sprite: "<svg>$&$'</svg>",
      rules: { tag: '$&$$$1' },
    });
    assert.equal(out, '<div><svg>$&$\'</svg>|$1$$|{"tag":"$&$$$1"}</div>');
  });

  test('single-source ICON_RULES and unknown icon guard validate and resolve safely', () => {
    assert.equal(isValidIconName('role-director'), true);
    assert.equal(isValidIconName('nonexistent-icon'), false);
    assert.equal(resolveIconName('nonexistent-icon'), ICON_RULES.statusDefault);
    assert.ok(Array.isArray(ICON_RULES.validNames));
    assert.deepEqual([...ICON_RULES.validNames].sort(), [...ICON_NAMES].sort());
  });

  test('executes live GET / inline script in node:vm mock DOM and validates rendered SVG <use> refs, fallbacks, statCards, and legend', async () => {
    const home = path.join(tmp, 'home-vm');
    const hub = createHub({ homeDir: home, appDataDir: path.join(tmp, 'app-vm'), sharedMemDir: path.join(tmp, 'mem-vm') });
    const srv = await startServer({
      port: 0,
      token: 'tok-vm-test',
      hub,
      env: { ...process.env, ORCHESTRA_KIT_MEMORY_DIR: path.join(tmp, 'mem-vm'), ORCHESTRA_KIT_HOME: home },
    });

    try {
      const res = await rawHttpGet(srv.port, '/?token=tok-vm-test', { Host: `127.0.0.1:${srv.port}` });
      assert.equal(res.status, 200);
      const html = res.body;
      const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>\s*<\/body>/);
      assert.ok(scriptMatch, 'expected inline <script> block right before </body>');

      function createMockNode(tagName, namespaceURI = null) {
        const attrs = Object.create(null);
        const listeners = Object.create(null);
        const node = {
          nodeType: 1,
          tagName: String(tagName || '').toUpperCase(),
          namespaceURI,
          style: Object.create(null),
          children: [],
          childNodes: [],
          isConnected: false,
          open: false,
          value: '',
          _text: '',
          get textContent() {
            return this._text;
          },
          set textContent(v) {
            this._text = String(v ?? '');
            this.children = [];
            this.childNodes = [];
          },
          setAttribute(k, v) {
            const key = String(k);
            const val = String(v);
            attrs[key] = val;
            if (key === 'open') this.open = true;
          },
          getAttribute(k) {
            return Object.prototype.hasOwnProperty.call(attrs, k) ? attrs[k] : null;
          },
          removeAttribute(k) {
            delete attrs[k];
            if (k === 'open') this.open = false;
          },
          addEventListener(type, fn) {
            if (!listeners[type]) listeners[type] = [];
            listeners[type].push(fn);
          },
          appendChild(child) {
            if (!child) return child;
            if (child.nodeType === 11) {
              const items = child.childNodes.slice();
              child.childNodes = [];
              child.children = [];
              for (const item of items) this.appendChild(item);
              return child;
            }
            this.childNodes.push(child);
            if (child.nodeType === 1) this.children.push(child);
            return child;
          },
          replaceChildren(...nodes) {
            this.childNodes = [];
            this.children = [];
            for (const n of nodes) this.appendChild(n);
          },
          focus() {},
          setSelectionRange() {},
        };
        return node;
      }

      const appEl = createMockNode('div');
      appEl.setAttribute('id', 'app');
      appEl.isConnected = true;

      const esInstances = [];
      class MockEventSource {
        constructor(url) {
          this.url = url;
          this.readyState = 1;
          this.listeners = Object.create(null);
          esInstances.push(this);
        }
        addEventListener(type, fn) {
          if (!this.listeners[type]) this.listeners[type] = [];
          this.listeners[type].push(fn);
        }
        close() {
          this.readyState = 2;
        }
      }

      const mockDocument = {
        hidden: false,
        activeElement: null,
        createElement(tag) {
          return createMockNode(tag, null);
        },
        createElementNS(ns, tag) {
          return createMockNode(tag, ns);
        },
        createTextNode(text) {
          return { nodeType: 3, textContent: String(text ?? '') };
        },
        createDocumentFragment() {
          return {
            nodeType: 11,
            childNodes: [],
            children: [],
            appendChild(child) {
              if (!child) return child;
              if (child.nodeType === 11) {
                for (const item of child.childNodes.slice()) this.appendChild(item);
                child.childNodes = [];
                child.children = [];
                return child;
              }
              this.childNodes.push(child);
              if (child.nodeType === 1) this.children.push(child);
              return child;
            },
          };
        },
        getElementById(id) {
          return id === 'app' ? appEl : null;
        },
        addEventListener() {},
      };

      const context = {
        document: mockDocument,
        location: { search: '?token=tok-vm-test' },
        navigator: { language: 'en-US' },
        URLSearchParams,
        EventSource: MockEventSource,
        fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
        setInterval: () => 0,
        setTimeout: () => 0,
        clearTimeout: () => {},
        Date,
      };
      context.window = context;
      context.globalThis = context;

      vm.runInNewContext(scriptMatch[1], context);
      assert.equal(esInstances.length, 1, 'expected EventSource connection');
      const snapHandlers = esInstances[0].listeners.snapshot || [];
      assert.equal(snapHandlers.length, 1, 'expected snapshot listener on EventSource');

      const snapshotPayload = {
        session: { phase: 'running', host: 'antigravity', title: 'VM DOM Test', id: 's1' },
        progress: {
          total: 2,
          done: 1,
          running: 1,
          failed: 0,
          percent: 50,
          items: [
            { title: 'Step A', status: 'done' },
            { title: 'Step B', status: 'weird-unknown-status' },
          ],
        },
        bots: [
          { id: 'b1', role: 'team-reviewer', external: false, tier: 'flash', status: 'running', livePhase: 'tool', durationMs: 1200 },
          { id: 'b2', role: 'mystery-custom-role', external: true, tier: 'mystery-tier', status: 'unknown-bot-status', livePhase: 'thinking', durationMs: 500 },
        ],
        tools: { total: 12, running: [{ name: 'read_file', elapsedMs: 100 }], recent: [], top: [], errors: 0 },
        skills: { used: [], catalogCount: 5 },
        board: { goal: 'G', tasks: [{ id: 'T1', title: 'Card', status: 'doing' }] },
        memory: { curated: 2, inbox: 1 },
        usage: { requests: 0, input: 0, cacheRead: 0, output: 0 },
        generatedAt: Date.now(),
      };

      snapHandlers[0]({ data: JSON.stringify(snapshotPayload) });

      function walk(node, visitor) {
        if (!node || node.nodeType !== 1) return;
        visitor(node);
        for (const c of node.children) walk(c, visitor);
      }

      const allElements = [];
      walk(appEl, (n) => allElements.push(n));

      const useEls = allElements.filter((n) => n.tagName === 'USE');
      assert.ok(useEls.length > 0, 'expected rendered <use> SVG elements');
      const iconNameSet = new Set(ICON_NAMES);
      for (const u of useEls) {
        const href = u.getAttribute('href') || '';
        assert.match(href, /^#st-i-.+/, `expected #st-i-<name> href, got ${href}`);
        const iconName = href.slice('#st-i-'.length);
        assert.ok(iconNameSet.has(iconName), `rendered <use> references unknown icon "${iconName}"`);
        assert.ok(html.includes(`id="st-i-${iconName}"`), `HTML sprite missing symbol for "${iconName}"`);
      }

      // Verify unknown status, role, and tier inputs fell back cleanly to valid icons
      const unknownStepIcon = allElements.find(
        (n) => n.tagName === 'SPAN' && n.getAttribute('data-s') === 'weird-unknown-status',
      );
      assert.ok(unknownStepIcon, 'expected statusIconNode for weird-unknown-status');
      assert.equal(unknownStepIcon.children[0].getAttribute('data-icon'), ICON_RULES.statusDefault);

      const unknownBotRow = allElements.find(
        (n) => n.tagName === 'DIV' && n.getAttribute('class') === 'st-bot-row'
          && n.children.some((c) => c.tagName === 'SPAN' && c.textContent === 'mystery-custom-role'),
      );
      assert.ok(unknownBotRow, 'expected bot row for mystery-custom-role');
      const roleWrap = unknownBotRow.children[0];
      assert.equal(roleWrap.children[0].getAttribute('data-icon'), 'role-external');
      assert.equal(roleWrap.children[1].children[0].getAttribute('data-icon'), 'role-external');
      const tierWrap = unknownBotRow.children[2];
      assert.equal(tierWrap.children[0].getAttribute('data-icon'), ICON_RULES.tierDefault);
      const unknownBotStatus = unknownBotRow.children[unknownBotRow.children.length - 1];
      assert.equal(unknownBotStatus.getAttribute('data-s'), 'unknown-bot-status');
      assert.equal(unknownBotStatus.children[0].getAttribute('data-icon'), ICON_RULES.statusDefault);

      // Verify statCards
      const statCards = allElements.filter(
        (n) => n.tagName === 'DIV' && n.getAttribute('class') === 'st-stat',
      );
      const statByKind = Object.fromEntries(statCards.map((c) => [c.getAttribute('data-kind'), c]));
      assert.equal(statByKind.total.getAttribute('data-zero'), 'false');
      assert.equal(statByKind.total.getAttribute('aria-label'), 'total 12');
      assert.equal(statByKind.running.getAttribute('data-zero'), 'false');
      assert.equal(statByKind.running.getAttribute('aria-label'), 'running 1');
      assert.equal(statByKind.error.getAttribute('data-zero'), 'true');
      assert.equal(statByKind.error.getAttribute('aria-label'), 'errors 0');

      // Verify details[data-key="legend"] starts collapsed
      const legendDetails = allElements.find(
        (n) => n.tagName === 'DETAILS' && n.getAttribute('data-key') === 'legend',
      );
      assert.ok(legendDetails, 'expected details[data-key="legend"]');
      assert.ok(!legendDetails.open, 'expected legend details to start collapsed');
      assert.equal(legendDetails.getAttribute('open'), null);
    } finally {
      await srv.close();
    }
  });
});
