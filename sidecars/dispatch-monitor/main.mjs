// SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial
// Copyright (c) 2026 vincent
// Sidecar entry point. Antigravity starts this process and supplies the
// loopback port and an access token through environment variables. Without
// them (manual run, other agents) it picks a free port and prints the URL.

import { startServer } from '../../lib/dispatch-hub/server.mjs';
import { createHub } from '../../lib/dispatch-hub/hub.mjs';
import { runAutoPromote } from '../../skills/team-memory/scripts/auto-promote.mjs';

const env = process.env;
const port = Number(env.ANTIGRAVITY_SIDECAR_WEB_PORT || env.ORCHESTRA_KIT_PANEL_PORT || 0);
const token = (env.ANTIGRAVITY_SIDECAR_UI_TOKEN || '').trim();
const hostScope = (env.ORCHESTRA_KIT_HOST_SCOPE || 'antigravity').trim().toLowerCase();

const panel = await startServer({
  port: Number.isInteger(port) && port > 0 && port < 65536 ? port : 0,
  token,
  version: env.ORCHESTRA_KIT_PANEL_VERSION || '2.0.0-alpha.2',
  hostScope,
  hub: createHub({ env, hostScope }),
  env,
});

console.log(`[orchestra-dispatch] listening on ${panel.origin}`);
if (!token) console.log(`[orchestra-dispatch] open ${panel.url}`);

let initTimer = null;
let schedTimer = null;
if (env.ORCHESTRA_KIT_NO_SCHEDULER !== '1') {
  const tickPromote = async () => {
    try {
      const res = await runAutoPromote({ trigger: 'schedule', env });
      if (res?.promoted?.length || res?.archived?.length) {
        console.log(`[orchestra-dispatch] auto-promote: ${res.promoted?.length || 0} promoted, ${res.archived?.length || 0} archived`);
      }
    } catch {
      // keep scheduler quiet and resilient
    }
  };
  initTimer = setTimeout(tickPromote, 60_000);
  initTimer.unref?.();
  schedTimer = setInterval(tickPromote, 30 * 60 * 1000);
  schedTimer.unref?.();
}

let closing = false;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  if (initTimer) clearTimeout(initTimer);
  if (schedTimer) clearInterval(schedTimer);
  await panel.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
