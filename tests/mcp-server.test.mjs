// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import { createMcpHandler, encodeFrame, runStdioServer } from '../lib/mcp/server.mjs';
import { eventsDir, readHubLock } from '../lib/dispatch-hub/store.mjs';
import { ensureHostPanel, probeHealth } from '../scripts/panel.mjs';
import { saveMemory } from '../skills/team-memory/scripts/team-memory.mjs';
import { buildSessionMemorySummary, listInbox } from '../lib/dispatch-hub/memory-reader.mjs';
import { createState } from '../lib/dispatch-hub/reducer.mjs';
import { makeTempDir, removeDir } from './helpers/tmp.mjs';

const HERE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE_DIR, '..');
const SERVER_PATH = path.join(REPO_ROOT, 'lib', 'mcp', 'server.mjs');

let tmp;

before(() => {
  tmp = makeTempDir('mcp-srv-test-');
});

after(() => {
  removeDir(tmp);
});

function createIsolatedEnv(name, extra = {}) {
  const base = path.join(tmp, name);
  const home = path.join(base, 'home');
  const kitHome = path.join(base, 'orchestra-kit-home');
  const memDir = path.join(base, 'shared-memory');
  fs.mkdirSync(home, { recursive: true });
  return {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    ORCHESTRA_KIT_HOME: kitHome,
    SHARED_MEMORY_DIR: memDir,
    ORCHESTRA_KIT_NO_SCHEDULER: '1',
    ORCHESTRA_KIT_NO_AUTO_OPEN: '1',
    ORCHESTRA_KIT_NO_AUTO_PANEL: '1',
    ANTIGRAVITY_CONVERSATION_ID: '',
    CODEX_THREAD_ID: '',
    ZCODE_SESSION_ID: '',
    DSH_SESSION_ID: '',
    ORCHESTRA_KIT_SESSION: 'mcp-test-sess',
    ...extra,
  };
}

class StdioMcpClient {
  constructor(child, framing = 'newline') {
    this.child = child;
    this.framing = framing;
    this.buffer = Buffer.alloc(0);
    this.pending = new Map();
    this.stderr = '';

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      this.stderr += chunk;
    });

    child.stdout.on('data', (chunk) => {
      this.buffer = Buffer.concat([this.buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
      this.#drain();
    });
  }

  #drain() {
    while (this.buffer.length > 0) {
      if (this.framing === 'newline') {
        const nl = this.buffer.indexOf(0x0a);
        if (nl === -1) break;
        const line = this.buffer.subarray(0, nl).toString('utf8').trim();
        this.buffer = this.buffer.subarray(nl + 1);
        if (!line) continue;
        this.#dispatch(JSON.parse(line));
      } else {
        const sep = this.buffer.indexOf('\r\n\r\n');
        if (sep === -1) break;
        const header = this.buffer.subarray(0, sep).toString('ascii');
        const m = header.match(/content-length\s*:\s*(\d+)/i);
        assert.ok(m, `Expected Content-Length header, got: ${header}`);
        const len = Number(m[1]);
        const bodyStart = sep + 4;
        if (this.buffer.length < bodyStart + len) break;
        const body = this.buffer.subarray(bodyStart, bodyStart + len).toString('utf8');
        this.buffer = this.buffer.subarray(bodyStart + len);
        this.#dispatch(JSON.parse(body));
      }
    }
  }

  #dispatch(msg) {
    if (msg && Object.prototype.hasOwnProperty.call(msg, 'id') && this.pending.has(msg.id)) {
      const { resolve } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      resolve(msg);
    }
  }

  sendRaw(chunk) {
    this.child.stdin.write(chunk);
  }

  notify(method, params = {}) {
    this.child.stdin.write(encodeFrame({ jsonrpc: '2.0', method, params }, this.framing));
  }

  request(id, method, params = {}, { splitChunks = false } = {}) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Timed out waiting for RPC id=${id} (${method}). stderr=${this.stderr}`));
      }, 10000);
      this.pending.set(id, {
        resolve: (msg) => {
          clearTimeout(timer);
          resolve(msg);
        },
      });
      const frame = Buffer.from(encodeFrame({ jsonrpc: '2.0', id, method, params }, this.framing), 'utf8');
      if (splitChunks && frame.length > 20) {
        const cut1 = 12;
        const cut2 = Math.floor(frame.length / 2);
        this.child.stdin.write(frame.subarray(0, cut1));
        setTimeout(() => this.child.stdin.write(frame.subarray(cut1, cut2)), 5);
        setTimeout(() => this.child.stdin.write(frame.subarray(cut2)), 10);
      } else {
        this.child.stdin.write(frame);
      }
    });
  }

  async close() {
    this.child.stdin.end();
    const exitCode = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { this.child.kill(); } catch {}
        reject(new Error(`MCP server did not exit cleanly. stderr=${this.stderr}`));
      }, 5000);
      this.child.on('exit', (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    assert.equal(exitCode, 0, `Expected exit code 0, stderr=${this.stderr}`);
  }
}

function spawnServer(host, env, framing = 'newline') {
  const child = spawn(process.execPath, [SERVER_PATH, '--host', host], {
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  return new StdioMcpClient(child, framing);
}

describe('Zero-dep Stdio MCP Server (--host scoped)', () => {
  test('stdio newline JSON-RPC exercises initialize, tools/list, board, skill_route, memory, and emit_event', async () => {
    const env = createIsolatedEnv('stdio-newline');
    const projectDir = path.join(tmp, 'proj-newline');
    const skillDir = path.join(projectDir, '.agents', 'skills', 'dicom-qa');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      [
        '---',
        'name: dicom-qa',
        'description: Use when auditing DICOM medical imaging headers and PACS QA workflows.',
        '---',
        '# DICOM QA',
      ].join('\n'),
      'utf8',
    );

    // Seed curated memory including a secret pattern to verify read-only redaction in slice
    saveMemory(env.SHARED_MEMORY_DIR, {
      type: 'project',
      slug: 'codex-mcp-notes',
      title: 'Codex MCP Architecture',
      description: 'Host-scoped stdio MCP server design',
      body: 'Use stdio framing for codex MCP integration.',
    });
    // Append a raw secret into the curated file directly to simulate legacy data
    const curatedFile = path.join(env.SHARED_MEMORY_DIR, 'project', 'project_codex-mcp-notes.md');
    const tok = 'sk-' + '1234567890abcdef12345678';
    fs.appendFileSync(curatedFile, `\nLegacy token ${tok} should be redacted.\n`, 'utf8');

    const client = spawnServer('codex', env, 'newline');
    try {
      const init = await client.request(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {} });
      assert.equal(init.result.protocolVersion, '2024-11-05');
      assert.deepEqual(init.result.capabilities, { tools: {} });
      assert.deepEqual(init.result.serverInfo, { name: 'orchestra-kit-mcp', version: '2.6.1' });

      client.notify('notifications/initialized', {});

      const ping = await client.request(2, 'ping');
      assert.deepEqual(ping.result, {});

      const listed = await client.request(3, 'tools/list');
      assert.equal(listed.result.tools.length, 7);
      assert.deepEqual(
        listed.result.tools.map((t) => t.name),
        [
          'orchestra_board',
          'orchestra_skill_route',
          'orchestra_memory_slice',
          'orchestra_memory_propose',
          'orchestra_memory_sync',
          'orchestra_emit_event',
          'orchestra_panel_url',
        ],
      );

      // 1. orchestra_board lifecycle
      const bInit = await client.request(4, 'tools/call', {
        name: 'orchestra_board',
        arguments: { action: 'init', project: projectDir, goal: 'Ship MCP server' },
      });
      assert.equal(bInit.result.isError, false);
      assert.equal(JSON.parse(bInit.result.content[0].text).eventEmitted, true);

      const bAdd = await client.request(5, 'tools/call', {
        name: 'orchestra_board',
        arguments: {
          action: 'add',
          project: projectDir,
          title: 'Build server',
          role: 'worker',
          tier: 'standard',
          files: ['lib/mcp/server.mjs'],
          doneWhen: 'node --test tests/mcp-server.test.mjs',
        },
      });
      const added = JSON.parse(bAdd.result.content[0].text);
      assert.equal(added.ok, true);
      assert.equal(added.task.id, 'T1');

      const bStart = await client.request(6, 'tools/call', {
        name: 'orchestra_board',
        arguments: { action: 'start', project: projectDir, id: 'T1', owner: 'codex-worker' },
      });
      assert.equal(JSON.parse(bStart.result.content[0].text).task.status, 'doing');

      const bSubAdd = await client.request(601, 'tools/call', {
        name: 'orchestra_board',
        arguments: { action: 'subtask', project: projectDir, id: 'T1', subtaskTitle: 'Verify framing', subtaskStatus: 'doing' },
      });
      const subAddData = JSON.parse(bSubAdd.result.content[0].text);
      assert.equal(subAddData.ok, true);
      assert.equal(subAddData.eventEmitted, true);
      assert.equal(subAddData.task.subtasks[0].id, 'S1');

      const bSubDone = await client.request(602, 'tools/call', {
        name: 'orchestra_board',
        arguments: { action: 'subtask', project: projectDir, id: 'T1', subtaskId: 'S1', subtaskStatus: 'done' },
      });
      assert.equal(JSON.parse(bSubDone.result.content[0].text).task.subtasks[0].status, 'done');

      const bCheck = await client.request(7, 'tools/call', {
        name: 'orchestra_board',
        arguments: { action: 'check', project: projectDir },
      });
      assert.equal(JSON.parse(bCheck.result.content[0].text).ok, true);

      const bList = await client.request(8, 'tools/call', {
        name: 'orchestra_board',
        arguments: { action: 'list', project: projectDir },
      });
      const boardList = JSON.parse(bList.result.content[0].text);
      assert.equal(boardList.goal, 'Ship MCP server');
      assert.equal(boardList.tasks.length, 1);

      // 2. orchestra_skill_route (writes catalog only under isolated ORCHESTRA_KIT_HOME)
      const routed = await client.request(9, 'tools/call', {
        name: 'orchestra_skill_route',
        arguments: { query: 'audit DICOM PACS medical imaging', root: projectDir, top: 3 },
      });
      const routePayload = JSON.parse(routed.result.content[0].text);
      assert.equal(routePayload.ok, true);
      assert.equal(routePayload.host, 'codex');
      assert.ok(routePayload.catalogFile.startsWith(env.ORCHESTRA_KIT_HOME));
      assert.equal(routePayload.subtasks[0].primary.name, 'dicom-qa');

      // 3. orchestra_memory_propose
      const prop = await client.request(10, 'tools/call', {
        name: 'orchestra_memory_propose',
        arguments: { task: 'T4', role: 'worker', note: 'Stdio framing verified for codex' },
      });
      const propData = JSON.parse(prop.result.content[0].text);
      assert.equal(propData.ok, true);
      assert.equal(propData.host, 'codex');
      assert.ok(propData.file.startsWith(env.SHARED_MEMORY_DIR));
      assert.ok(fs.existsSync(propData.file));
      assert.match(fs.readFileSync(propData.file, 'utf8'), /agent=codex \| role=worker \| task=T4/);

      // 4. orchestra_memory_slice (read-only + secret redaction + maxChars)
      const sliced = await client.request(11, 'tools/call', {
        name: 'orchestra_memory_slice',
        arguments: { query: 'Codex MCP stdio framing', maxChars: 240 },
      });
      const sliceData = JSON.parse(sliced.result.content[0].text);
      assert.equal(sliceData.ok, true);
      assert.equal(sliceData.readOnly, true);
      assert.ok(sliceData.count >= 1);
      assert.ok(sliceData.markdown.length <= 240);
      assert.equal(sliceData.markdown.includes('1234567890abcdef'), false);

      // 5. orchestra_emit_event (forces host: codex and lands in events/codex/)
      const emitted = await client.request(12, 'tools/call', {
        name: 'orchestra_emit_event',
        arguments: {
          kind: 'tool.start',
          session: 'codex-e2e-1',
          payload: { id: 'call-1', name: 'run_command', summary: 'node --test', host: 'antigravity' },
        },
      });
      const emitData = JSON.parse(emitted.result.content[0].text);
      assert.equal(emitData.ok, true);
      assert.equal(emitData.host, 'codex');
      assert.equal(emitData.event.host, 'codex');
      const expectedDir = eventsDir(env, 'codex');
      const evFile = path.join(expectedDir, 'codex-e2e-1.ndjson');
      assert.ok(fs.existsSync(evFile), `Expected event file in ${expectedDir}`);
      const records = fs.readFileSync(evFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.equal(records.at(-1).host, 'codex');
      assert.equal(records.at(-1).kind, 'tool.start');

      // Board snapshot events also landed in events/codex/
      const boardEvFile = path.join(expectedDir, 'mcp-test-sess.ndjson');
      assert.ok(fs.existsSync(boardEvFile));
      const boardRecords = fs.readFileSync(boardEvFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
      assert.ok(boardRecords.some((r) => r.kind === 'board.snapshot' && r.host === 'codex'));
    } finally {
      await client.close();
    }
  });

  test('stdio Content-Length framing handles chunked UTF-8 payloads and replies in Content-Length', async () => {
    const env = createIsolatedEnv('stdio-content-length');
    const client = spawnServer('codex', env, 'content-length');

    try {
      const init = await client.request(101, 'initialize', { protocolVersion: '2024-11-05' }, { splitChunks: true });
      assert.equal(init.result.protocolVersion, '2024-11-05');
      assert.equal(init.result.serverInfo.name, 'orchestra-kit-mcp');

      client.notify('notifications/initialized', {});

      const list = await client.request(102, 'tools/list');
      assert.equal(list.result.tools.length, 7);

      const noteRes = await client.request(
        103,
        'tools/call',
        {
          name: 'orchestra_emit_event',
          arguments: {
            kind: 'note',
            session: 'cl-utf8-1',
            payload: { text: '中文多字节内容测试 — Codex Content-Length' },
          },
        },
        { splitChunks: true },
      );
      const parsed = JSON.parse(noteRes.result.content[0].text);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.host, 'codex');
      assert.match(parsed.event.text, /中文多字节内容测试/);

      const evFile = path.join(eventsDir(env, 'codex'), 'cl-utf8-1.ndjson');
      assert.ok(fs.existsSync(evFile));
    } finally {
      await client.close();
    }
  });

  test('createMcpHandler enforces read-only memory slice and mock + live panel URL isolation', async () => {
    const env = createIsolatedEnv('handler-unit');
    // Confirm orchestra_memory_slice does not create SHARED_MEMORY_DIR when missing
    const missingMemHandler = createMcpHandler({ hostScope: 'dsh', env });
    const sliceEmpty = await missingMemHandler.handleRequest({
      jsonrpc: '2.0',
      id: 1,
      method: 'tools/call',
      params: { name: 'orchestra_memory_slice', arguments: { query: 'anything' } },
    });
    const sliceEmptyData = JSON.parse(sliceEmpty.result.content[0].text);
    assert.equal(sliceEmptyData.ok, true);
    assert.equal(sliceEmptyData.count, 0);
    assert.equal(fs.existsSync(env.SHARED_MEMORY_DIR), false);

    // Mock panelLauncher injection test
    let seenLauncherOpts = null;
    const mockHandler = createMcpHandler({
      hostScope: 'dsh',
      env,
      panelLauncher: async (opts) => {
        seenLauncherOpts = opts;
        return {
          reused: false,
          host: opts.hostScope,
          port: 43210,
          origin: 'http://127.0.0.1:43210',
          url: 'http://127.0.0.1:43210/?token=abc',
        };
      },
    });

    const notRunning = await mockHandler.handleRequest({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: { name: 'orchestra_panel_url', arguments: { ensureRunning: false } },
    });
    assert.equal(JSON.parse(notRunning.result.content[0].text).running, false);

    const mockedPanel = await mockHandler.handleRequest({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { name: 'orchestra_panel_url', arguments: { ensureRunning: true, port: 0 } },
    });
    const mockData = JSON.parse(mockedPanel.result.content[0].text);
    assert.equal(seenLauncherOpts.hostScope, 'dsh');
    assert.equal(mockData.host, 'dsh');
    assert.equal(mockData.isolated, true);
    assert.equal(mockData.port, 43210);

    // Live panel launch + reuse + clean teardown for codex
    const livePanel = await ensureHostPanel({ hostScope: 'codex', port: 0, env, reuse: false });
    try {
      const codexHandler = createMcpHandler({ hostScope: 'codex', env });
      const liveCheck = await codexHandler.handleRequest({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'orchestra_panel_url', arguments: { ensureRunning: true } },
      });
      const liveData = JSON.parse(liveCheck.result.content[0].text);
      assert.equal(liveData.ok, true);
      assert.equal(liveData.running, true);
      assert.equal(liveData.reused, true);
      assert.equal(liveData.host, 'codex');
      assert.equal(liveData.port, livePanel.port);
      assert.equal(liveData.isolated, true);

      // Ensure another host scope ('zcode') does NOT see codex's panel
      const zcodeHandler = createMcpHandler({ hostScope: 'zcode', env });
      const zcodeCheck = await zcodeHandler.handleRequest({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'orchestra_panel_url', arguments: { ensureRunning: false } },
      });
      const zcodeData = JSON.parse(zcodeCheck.result.content[0].text);
      assert.equal(zcodeData.running, false);
      assert.equal(zcodeData.host, 'zcode');
    } finally {
      await livePanel.close();
    }

    // Live detached launch via orchestra_panel_url for zcode + PID teardown
    const zcodeHandler = createMcpHandler({ hostScope: 'zcode', env });
    let spawnedPid = null;
    try {
      const launched = await zcodeHandler.handleRequest({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'orchestra_panel_url', arguments: { ensureRunning: true, port: 0, open: false } },
      });
      const launchedData = JSON.parse(launched.result.content[0].text);
      assert.equal(launchedData.ok, true);
      assert.equal(launchedData.host, 'zcode');
      assert.equal(launchedData.isolated, true);
      assert.ok(launchedData.port > 0);
      const lock = readHubLock(env, 'zcode');
      assert.ok(lock && lock.pid);
      spawnedPid = lock.pid;
      const health = await probeHealth(launchedData.port);
      assert.equal(health?.ok, true);
      assert.equal(health?.hostScope, 'zcode');
    } finally {
      if (spawnedPid) {
        try { process.kill(spawnedPid, 'SIGTERM'); } catch {}
      }
    }
  });

  test('rejects oversized Content-Length frame with -32600 without crashing stdio server', async () => {
    const env = createIsolatedEnv('oversize-cl');
    const child = spawn(process.execPath, [SERVER_PATH, '--host', 'codex'], { env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    let stdout = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d) => { stdout += d; });
    try {
      child.stdin.write('Content-Length: 99999999\r\n\r\n');
      await new Promise((r) => setTimeout(r, 150));
      child.stdin.end();
      await new Promise((resolve) => child.on('exit', resolve));
      assert.match(stdout, /Content-Length out of range/);
    } finally {
      try { child.kill('SIGTERM'); } catch {}
    }
  });

  test('triggers auto-panel once through shared dispatchRaw for both newline and content-length framings', async () => {
    for (const framing of ['newline', 'content-length']) {
      const env = createIsolatedEnv(`autopanel-${framing}`, { ORCHESTRA_KIT_NO_AUTO_PANEL: '0' });
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      let outText = '';
      stdout.setEncoding('utf8');
      stdout.on('data', (d) => { outText += d; });

      const calls = [];
      const launcher = async (opts) => {
        calls.push(opts);
        return { host: opts.hostScope, reused: calls.length > 1, port: 45123, origin: 'http://127.0.0.1:45123', url: 'http://127.0.0.1:45123/?token=t' };
      };

      const { done } = runStdioServer({ hostScope: 'codex', env, stdin, stdout, panelLauncher: launcher, autoPanel: true });
      stdin.write(encodeFrame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {} } }, framing));
      stdin.write(encodeFrame({ jsonrpc: '2.0', id: 2, method: 'ping' }, framing));
      stdin.end();
      await done;
      await new Promise((r) => setImmediate(r));

      assert.equal(calls.length, 1, `expected exactly 1 auto-panel launch for ${framing}`);
      assert.equal(calls[0].hostScope, 'codex');
      assert.equal(calls[0].reuse, true);
      assert.equal(calls[0].spawnDetached, true);
      assert.equal(calls[0].autoOpen, false);
      assert.match(outText, /orchestra-kit-mcp/);
    }

    // Invalid JSON must NOT trigger auto-panel
    const badEnv = createIsolatedEnv('autopanel-invalid-json', { ORCHESTRA_KIT_NO_AUTO_PANEL: '0' });
    const badIn = new PassThrough();
    const badOut = new PassThrough();
    let badCalls = 0;
    const { done: badDone } = runStdioServer({
      hostScope: 'codex',
      env: badEnv,
      stdin: badIn,
      stdout: badOut,
      panelLauncher: async () => { badCalls += 1; },
      autoPanel: true,
    });
    badIn.write('{not valid json\n');
    badIn.end();
    await badDone;
    await new Promise((r) => setImmediate(r));
    assert.equal(badCalls, 0);

    // Live orchestra_panel_url transitions displayVerified: false -> true -> false with a real SSE viewer
    const liveEnv = createIsolatedEnv('autopanel-sse-verify', { ORCHESTRA_KIT_NO_AUTO_OPEN: '0' });
    const opened = [];
    const opener = (u) => opened.push(u);
    const p1 = await ensureHostPanel({ hostScope: 'codex', env: liveEnv, reuse: true, autoOpen: true, opener });
    const codexHandler = createMcpHandler({ hostScope: 'codex', env: liveEnv });
    try {
      assert.equal(p1.reused, false);
      assert.equal(p1.launchAttempted, true);
      assert.equal(p1.opened, false);
      assert.equal(p1.displayVerified, false);
      assert.equal(p1.needsHostOpen, true);
      assert.equal(opened.length, 1);

      const beforeView = JSON.parse((await codexHandler.handleRequest({
        jsonrpc: '2.0',
        id: 201,
        method: 'tools/call',
        params: { name: 'orchestra_panel_url', arguments: { ensureRunning: false } },
      })).result.content[0].text);
      assert.equal(beforeView.running, true);
      assert.equal(beforeView.activeClients, 0);
      assert.equal(beforeView.displayVerified, false);
      assert.equal(beforeView.needsHostOpen, true);
      assert.match(beforeView.recommendedAction, /built-in browser/i);

      const sseRes = await fetch(`${p1.origin}/api/stream?token=${encodeURIComponent(p1.token)}`);
      const reader = sseRes.body.getReader();
      await reader.read();

      const duringView = JSON.parse((await codexHandler.handleRequest({
        jsonrpc: '2.0',
        id: 202,
        method: 'tools/call',
        params: { name: 'orchestra_panel_url', arguments: { ensureRunning: false } },
      })).result.content[0].text);
      assert.equal(duringView.running, true);
      assert.equal(duringView.activeClients, 1);
      assert.equal(duringView.displayVerified, true);
      assert.equal(duringView.needsHostOpen, false);

      const pLive = await ensureHostPanel({ hostScope: 'codex', env: liveEnv, reuse: true, autoOpen: true, opener });
      assert.equal(pLive.reused, true);
      assert.equal(pLive.displayVerified, true);
      assert.equal(pLive.needsHostOpen, false);
      assert.equal(opened.length, 1);

      await reader.cancel();
      for (let i = 0; i < 20; i += 1) {
        const h = await probeHealth(p1.port);
        if (Number(h?.activeClients || 0) === 0) break;
        await new Promise((r) => setTimeout(r, 25));
      }

      const afterView = JSON.parse((await codexHandler.handleRequest({
        jsonrpc: '2.0',
        id: 203,
        method: 'tools/call',
        params: { name: 'orchestra_panel_url', arguments: { ensureRunning: false } },
      })).result.content[0].text);
      assert.equal(afterView.running, true);
      assert.equal(afterView.activeClients, 0);
      assert.equal(afterView.displayVerified, false);
      assert.equal(afterView.needsHostOpen, true);
    } finally {
      await p1.close();
    }
  });

  test('auto-binds orchestra_board and orchestra_emit_event to active Codex session UUID when env session is unset', async () => {
    const projDir = path.join(tmp, 'proj-codex-autobind');
    const codexSessDir = path.join(tmp, 'codex-autobind-sessions', '2026', '12', '24');
    fs.mkdirSync(projDir, { recursive: true });
    fs.mkdirSync(codexSessDir, { recursive: true });
    const activeUuid = '019e201e-4b3a-7443-b36f-5ed1d25ba0d6';
    const rolloutFile = path.join(codexSessDir, `rollout-2026-12-24T03-00-00-${activeUuid}.jsonl`);
    fs.writeFileSync(rolloutFile, JSON.stringify({
      type: 'session_meta',
      payload: { id: activeUuid, cwd: projDir, model_provider: 'openai' },
    }) + '\n');

    const env = createIsolatedEnv('codex-autobind', {
      ORCHESTRA_KIT_SESSION: '',
      CODEX_SESSIONS_DIR: path.join(tmp, 'codex-autobind-sessions'),
    });

    const handler = createMcpHandler({ hostScope: 'codex', env });
    const initRes = JSON.parse((await handler.handleRequest({
      jsonrpc: '2.0',
      id: 301,
      method: 'tools/call',
      params: { name: 'orchestra_board', arguments: { action: 'init', project: projDir, goal: 'Auto bind' } },
    })).result.content[0].text);
    assert.equal(initRes.ok, true);
    assert.equal(initRes.session, activeUuid);
    assert.equal(initRes.eventEmitted, true);

    const emitRes = JSON.parse((await handler.handleRequest({
      jsonrpc: '2.0',
      id: 302,
      method: 'tools/call',
      params: { name: 'orchestra_emit_event', arguments: { kind: 'note', payload: { text: 'bound' } } },
    })).result.content[0].text);
    assert.equal(emitRes.ok, true);
    assert.equal(emitRes.event.session, activeUuid);
    assert.ok(fs.existsSync(path.join(eventsDir(env, 'codex'), `${activeUuid}.ndjson`)));
    assert.equal(fs.existsSync(path.join(eventsDir(env, 'codex'), 'default.ndjson')), false);

    // orchestra_memory_sync status & local-only setup
    const syncRes = JSON.parse((await handler.handleRequest({
      jsonrpc: '2.0',
      id: 303,
      method: 'tools/call',
      params: { name: 'orchestra_memory_sync', arguments: { action: 'setup', localOnly: true } },
    })).result.content[0].text);
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.mode, 'local-only');
    assert.equal(syncRes.status.repoName, 'UniversalMemory-OrchestraKitCreated');

    // Device-sharded orchestra_memory_propose writes session= and matches Session tab summary
    const propRes = JSON.parse((await handler.handleRequest({
      jsonrpc: '2.0',
      id: 304,
      method: 'tools/call',
      params: { name: 'orchestra_memory_propose', arguments: { task: 'v21-smoke', role: 'director', note: 'sharded with session' } },
    })).result.content[0].text);
    assert.equal(propRes.ok, true);
    assert.equal(propRes.session, activeUuid);
    const inboxContent = fs.readFileSync(propRes.file, 'utf8');
    assert.match(inboxContent, new RegExp(`session=${activeUuid}`));
    const parsedInbox = listInbox(env.SHARED_MEMORY_DIR).items;
    const summary = buildSessionMemorySummary(createState(activeUuid), [], parsedInbox);
    assert.equal(summary.capturedEntries.length, 1);
    assert.equal(summary.capturedEntries[0].sessionId, activeUuid);
  });

  test('keeps Zcode MCP session sticky across concurrent rollouts so boards never cross-contaminate', async () => {
    const rolloutDir = path.join(tmp, 'zcode-sticky-rollout');
    const projA = path.join(tmp, 'zcode-proj-a');
    const projB = path.join(tmp, 'zcode-proj-b');
    fs.mkdirSync(rolloutDir, { recursive: true });
    fs.mkdirSync(projA, { recursive: true });
    fs.mkdirSync(projB, { recursive: true });

    const fA = path.join(rolloutDir, 'model-io-sess_mine-aaaa.jsonl');
    fs.writeFileSync(fA, JSON.stringify({ request: { messages: [{ role: 'user', content: `Working in ${projA}` }] } }) + '\n');
    const env = createIsolatedEnv('zcode-sticky', {
      ORCHESTRA_KIT_SESSION: '',
      ZCODE_ROLLOUT_DIR: rolloutDir,
    });
    const handler = createMcpHandler({ hostScope: 'zcode', env });

    const initA = JSON.parse((await handler.handleRequest({
      jsonrpc: '2.0',
      id: 401,
      method: 'tools/call',
      params: { name: 'orchestra_board', arguments: { action: 'init', project: projA, goal: 'My board' } },
    })).result.content[0].text);
    assert.equal(initA.session, 'sess_mine-aaaa');

    // Another Zcode session suddenly writes a newer rollout while mine is active
    const fB = path.join(rolloutDir, 'model-io-sess_other-bbbb.jsonl');
    fs.writeFileSync(fB, JSON.stringify({ request: { messages: [{ role: 'user', content: `Working in ${projB}` }] } }) + '\n');
    const now = Date.now();
    fs.utimesSync(fA, new Date(now - 5000), new Date(now - 5000));
    fs.utimesSync(fB, new Date(now + 1000), new Date(now + 1000));

    // Subsequent board update & emit_event must stay bound to sess_mine-aaaa!
    const addA = JSON.parse((await handler.handleRequest({
      jsonrpc: '2.0',
      id: 402,
      method: 'tools/call',
      params: { name: 'orchestra_board', arguments: { action: 'add', project: projA, title: 'Mine card' } },
    })).result.content[0].text);
    assert.equal(addA.session, 'sess_mine-aaaa');

    const emitA = JSON.parse((await handler.handleRequest({
      jsonrpc: '2.0',
      id: 403,
      method: 'tools/call',
      params: { name: 'orchestra_emit_event', arguments: { kind: 'note', payload: { text: 'stay mine' } } },
    })).result.content[0].text);
    assert.equal(emitA.event.session, 'sess_mine-aaaa');
    assert.equal(fs.existsSync(path.join(eventsDir(env, 'zcode'), 'sess_other-bbbb.ndjson')), false);
  });

  test('orchestra_board action="subtask" supports batch subtasks string and array inputs', async () => {
    const proj = path.join(tmp, 'mcp-subtask-batch');
    fs.mkdirSync(proj, { recursive: true });
    const env = createIsolatedEnv('mcp-subtask-batch');
    const handler = createMcpHandler({ hostScope: 'zcode', env });

    await handler.handleRequest({
      jsonrpc: '2.0',
      id: 501,
      method: 'tools/call',
      params: { name: 'orchestra_board', arguments: { action: 'init', project: proj, goal: 'Subtask batch' } },
    });
    const added = JSON.parse((await handler.handleRequest({
      jsonrpc: '2.0',
      id: 502,
      method: 'tools/call',
      params: { name: 'orchestra_board', arguments: { action: 'add', project: proj, title: 'Card 1' } },
    })).result.content[0].text);

    const batchPipe = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 503,
      method: 'tools/call',
      params: {
        name: 'orchestra_board',
        arguments: { action: 'subtask', project: proj, id: added.task.id, subtasks: 'Step 1|Step 2' },
      },
    });
    assert.equal(batchPipe.result.isError, false);
    const pipeData = JSON.parse(batchPipe.result.content[0].text);
    assert.equal(pipeData.ok, true);
    assert.equal(pipeData.eventEmitted, true);
    assert.deepEqual(pipeData.task.subtasks.map((s) => s.title), ['Step 1', 'Step 2']);

    const batchArr = await handler.handleRequest({
      jsonrpc: '2.0',
      id: 504,
      method: 'tools/call',
      params: {
        name: 'orchestra_board',
        arguments: {
          action: 'subtask',
          project: proj,
          id: added.task.id,
          subtasks: [{ id: 'S1', title: 'Step 1 done', status: 'done' }, 'Step 3'],
        },
      },
    });
    assert.equal(batchArr.result.isError, false);
    const arrData = JSON.parse(batchArr.result.content[0].text);
    assert.equal(arrData.task.subtasks.length, 3);
    assert.equal(arrData.task.subtasks[0].title, 'Step 1 done');
    assert.equal(arrData.task.subtasks[0].status, 'done');
    assert.equal(arrData.task.subtasks[2].title, 'Step 3');
  });

  test('orchestra_skill_route prefers active host plugin copy and writes host-scoped catalog', async () => {
    const env = createIsolatedEnv('mcp-skill-host-iso');
    const proj = path.join(tmp, 'proj-skill-host-iso');
    fs.mkdirSync(proj, { recursive: true });

    const writeDummySkill = (base, name, desc) => {
      const dir = path.join(base, name);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: ${desc}\n---\n# ${name}\n`, 'utf8');
    };
    writeDummySkill(path.join(env.HOME, '.gemini', 'config', 'plugins', 'orchestra-kit', 'skills'), 'orchestra-kit', 'Multi-bot orchestration. Trigger: orchestra.');
    writeDummySkill(path.join(env.HOME, '.zcode', 'plugin-workspace', 'orchestra-kit', 'skills'), 'orchestra-kit', 'Multi-bot orchestration. Trigger: orchestra.');

    const zHandler = createMcpHandler({ hostScope: 'zcode', env });
    const zRes = await zHandler.handleRequest({
      jsonrpc: '2.0',
      id: 601,
      method: 'tools/call',
      params: { name: 'orchestra_skill_route', arguments: { query: 'orchestra', root: proj } },
    });
    assert.equal(zRes.result.isError, false);
    const zData = JSON.parse(zRes.result.content[0].text);
    assert.ok(zData.catalogFile.endsWith('skill-catalog.zcode.json'));
    assert.match(zData.subtasks[0].primary.skillMdPath.replace(/\\/g, '/'), /\.zcode\/plugin-workspace\/orchestra-kit\/skills\/orchestra-kit\/SKILL\.md$/);

    const aHandler = createMcpHandler({ hostScope: 'antigravity', env });
    const aRes = await aHandler.handleRequest({
      jsonrpc: '2.0',
      id: 602,
      method: 'tools/call',
      params: { name: 'orchestra_skill_route', arguments: { query: 'orchestra', root: proj } },
    });
    assert.equal(aRes.result.isError, false);
    const aData = JSON.parse(aRes.result.content[0].text);
    assert.ok(aData.catalogFile.endsWith('skill-catalog.antigravity.json'));
    assert.match(aData.subtasks[0].primary.skillMdPath.replace(/\\/g, '/'), /\.gemini\/config\/plugins\/orchestra-kit\/skills\/orchestra-kit\/SKILL\.md$/);
  });
});
