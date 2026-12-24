# Orchestra Kit (Universal Edition) — Clean-Room Architecture & Dispatch Panel Design

**Document Version**: `2026-12-24_V2.1-alpha.1`  
**Package Version**: `2.1.0-alpha.1`  
**Author / Licensor**: `vincent` (`AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial`, see `../LICENSE`, `../COMMERCIAL-LICENSE.md`, and `../NOTICE`)

---

## 1. Clean-Room Scope & Multi-Host Decoupling (`v2.0.0-alpha.2`)

`orchestra-kit` (`Orchestra Kit (Universal Edition)`) separates the host-neutral core from thin host adapters and per-target build emitters:
- **Immutable shared core (`lib/dispatch-hub/`, `skills/`, `scripts/`)**: `schema.mjs` (idempotent tool counts + secret redaction), `reducer.mjs`, `store.mjs` (events partitioned under `$ORCHESTRA_KIT_HOME/telemetry/events/<host>/<session>.ndjson` + per-host `hub-<host>.lock`), `board.mjs`, `team-memory.mjs` + `auto-promote.mjs`, `skill-catalog.mjs`, `panel.html` + `icons.mjs`.
- **Host adapters (`lib/adapters/`, `lib/mcp/`)**:
  - Transcript tail adapters: `lib/dispatch-hub/antigravity.mjs` (Antigravity), `lib/adapters/transcripts/codex.mjs` (`codex-cli 0.174+` rollout JSONL), and `lib/adapters/transcripts/zcode.mjs` (Zcode `model-io-sess_*.jsonl`).
  - Unified fail-open hook bridge (`lib/adapters/hook-bridge.mjs`, `scripts/hook-bridge.mjs`) supporting Antigravity (`injectSteps`), Codex/Zcode/DSH (`hookSpecificOutput`).
  - Zero-dependency Stdio MCP server (`lib/mcp/server.mjs`) exposing `orchestra_board`, `orchestra_skill_route`, `orchestra_memory_slice`, `orchestra_memory_propose`, `orchestra_emit_event`, and `orchestra_panel_url` strictly bound to `--host`.
- **Multi-target compiler (`templates/agents/` + `targets/`)**: Emits native packages for **Antigravity** (`dist/antigravity/orchestra-kit/`), **Codex** (`dist/codex/orchestra-kit/`), **Zcode** (`dist/zcode/orchestra-kit/`), and **DeepSeekHarness** (`dist/dsh/dsh-plugin-orchestra-kit/`, Cordis ESM plugin).

## 1.1 Strict Host-Scoped Panel Isolation

- Panels **never mix sessions across hosts**: `createHub({ hostScope })` and `startServer({ hostScope })` discover only the bound host's transcript adapter and `events/<host>/` stream, reject mismatched foreign `host` writes on `POST /api/events`, and filter `Session` memory captures to `agent === hostScope`.
- Cross-agent shared memory (`~/.agents/memory/` `Mine` & `Pending` views) remains shared across hosts and protected by `.write.lock` before auto-promote cooldown evaluation.

## 2. Universal Dispatch Event Schema (v1)

All telemetry producers emit normalized JSON objects (`v: 1`) validated by `lib/dispatch-hub/schema.mjs`:

| Event `kind` | Payload Summary | Primary Producers |
| --- | --- | --- |
| `session.start` | `title`, `model`, `workspace` | Antigravity transcript adapter, external callers |
| `session.phase` | `phase` (`running` \| `idle`) | Transcript adapter, `hook-telemetry.mjs` (`PostInvocation`/`Stop`) |
| `plan.update` | `items: [{ title, status }]` (`pending\|running\|done\|failed\|skipped`) | Transcript `update_steps` call |
| `plan.focus` | `text` | Transcript `update_focus` call |
| `tool.start` / `tool.end` | `id`, `name`, `summary` (redacted), `ok`, `ms`, `quiet` | Transcript tool calls + `GENERIC` results, `hook-telemetry.mjs` |
| `bot.start` / `bot.end` | `id`, `role`, `type`, `tier`, `task`, `external`, `ok`, `note` | Transcript `invoke_subagent`/`run_workflow`, `run-external.mjs` |
| `skill.assign` | `skill`, `subtask` | Transcript `read_file` on `SKILL.md`, explicit `POST /api/events` |
| `usage` | `model`, `input`, `cacheRead`, `output` | Transcript `PLANNER_RESPONSE` usage counters |
| `board.snapshot` | `goal`, `tasks` (`id`, `title`, `status`, `role`, `tier`, `owner`) | `scripts/board.mjs` (`init`, `add`, `start`, `update`) |
| `memory.activity` | `action` (`inject` \| `read` \| `cmd`), `target`, `detail` | Transcript `SessionStart` / `read_file` / `team-memory.mjs` calls |
| `session.summary` | `lastAsk`, `lastOutcome` | Transcript `USER_INPUT` / `PLANNER_RESPONSE` |
| `note` | `text` | Explicit agent/user notes |

`lib/dispatch-hub/reducer.mjs` folds events per session into a bounded snapshot (`RECENT_TOOLS = 200`, `staleAfterMs = 180_000`) and exposes `progress`, `bots`, `tools`, `skills`, `board`, `usage`, `memory`, and `notes`.

## 3. Multi-Source Collection & Universal Agent Hub

`lib/dispatch-hub/hub.mjs` aggregates three non-intrusive data sources without modifying host binaries:
1. **Antigravity Transcript Tail (`antigravity.mjs`)**: Incremental byte-offset reader (`JsonlTail` in `store.mjs`, capped initial tail for files > 64 MiB) mapping `USER_INPUT`, `PLANNER_RESPONSE` (`tool_calls` + token counts), `GENERIC` step results, and `sender=<uuid>` subagent completion markers.
2. **Local Event NDJSON Store (`store.mjs`)**: Appends validated events to `$ORCHESTRA_KIT_HOME/telemetry/events/<session>.ndjson` (default `~/.orchestra-kit/telemetry/events/`) written by `board.mjs`, `run-external.mjs`, `hook-telemetry.mjs`, or `POST /api/events`.
3. **Catalog, Read-Only Shared Memory, Hybrid AI Summary & Tri-Gate Auto-Promotion (`memory-reader.mjs` + `memory-summary.mjs` + `auto-promote.mjs`)**: Tracks `skill-catalog.json` count, indexes `~/.agents/memory/` curated entries (`我的` / `Mine`) and multi-format `inbox/` drafts (`待整理` / `Pending`), serves `GET /api/memory/overview`, `GET /api/memory/item`, and `POST /api/memory/summarize`, and runs `hybrid` Tri-Gate auto-promotion via non-blocking `Stop` T1 triggers plus Sidecar T2/T3 timers with `.write.lock`, `MEMORY.md` budget guard, backups, and `rollback` support.

To avoid double-counting tool calls when the transcript adapter is active on Antigravity, `team-dispatch-telemetry` ships with `"enabled": false` in `hooks.json` and is meant for hosts or modes without a readable transcript.

## 4. Sidecar UI, Anti-Overlap & Security Boundaries

### 4.1 Native Coexistence & Anti-Overlap
- **Host-managed Auxiliary Pane**: `sidecars/dispatch-monitor/sidecar.json` declares `has_web_ui: true` with `entrypoint: "SIDECAR_UI_ENTRYPOINT_AUX_PANE"`. Antigravity renders the panel inside its own right-hand split/tabbed container rather than as an injected `position: fixed` overlay, eliminating pixel collision with `agy-powertools` or native sidebars.
- **Visual Differentiation & Theme Inheritance**: `panel.html` marks `[data-st-dispatch-root="panel"]`, uses a 4px teal header accent (`--st-accent: #14b8a6`), and falls back cleanly on standard semantic CSS custom properties (`--background`, `--foreground`, `--card`, `--border`, `--muted-foreground`, `--success`, `--warning`, `--error`).
- **General-Agent Portability**: Running `npm run panel` starts the same loopback server (`port: 0`) with an auto-generated bearer token URL for browser or IDE webview viewing from Claude Code, Codex, or CLI workflows.

### 4.2 Security Model
- **Loopback & Host Guard**: Binds strictly to `127.0.0.1` and accepts loopback `Host` headers (`127.0.0.1`, `localhost`, `[::1]`, or `*.localhost` on any proxy port) or requests presenting the valid sidecar token (`403` otherwise) to prevent DNS rebinding while supporting host reverse proxies.
- **Constant-Time Token Auth**: Every `/api/*` route checks `x-sidecar-token` or `?token=` against `ANTIGRAVITY_SIDECAR_UI_TOKEN` (or random 18-byte `base64url` token) using `crypto.timingSafeEqual`.
- **Strict CSP & Safe DOM**: `GET /` serves `Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'`. `panel.html` constructs all nodes with `document.createElement` and `textContent` — zero `innerHTML`, `outerHTML`, `insertAdjacentHTML`, `document.write`, or `eval`.
- **Secret Redaction**: `schema.mjs` redacts API keys, Bearer/Basic headers, and `token=`/`password=` assignments before storing event summaries or logs.

---

## 5. Multi-Host Maintenance SOP (Hub-and-Spoke)

To maximize per-host diagnostic accuracy while preventing cross-host regressions, maintenance follows the **Hub-and-Spoke** model documented in [CONTRIBUTING.md](../CONTRIBUTING.md):

- **Spoke (Host Agent owns directly in a source-repo branch/worktree)**: `lib/adapters/transcripts/<host>.mjs`, `targets/<host>.mjs`, and `tests/adapter-<host>.test.mjs`.
- **Hub (Director / Coordinator owns)**: `lib/dispatch-hub/*`, `lib/mcp/server.mjs`, `scripts/*`, `targets/common.mjs`, `panel.html`, and cross-host integration tests.
- Installed plugin caches are **never** edited directly; all changes must pass `check-bundle.mjs` → `build.mjs --target all --skip-tests` → full `node --test tests/*.test.mjs`.

---

## 6. Next Milestone — Cross-Device & Cloud Agent Memory GitHub Sync (Planned)

After `v2.0.0-alpha.2` is released on `main`, a dedicated branch will implement multi-directional shared memory synchronization with default **private** repository name **`UniversalMemory-OrchestraKitCreated`**:

1. **Private-repo security**: reject public remotes by default, re-scan staged diffs with `redactSecrets()` prior to push, authenticate cloud agents strictly via in-memory `GIT_ASKPASS` (`SHARED_MEMORY_GIT_TOKEN`), and `.gitignore` lock/tmp files.
2. **Zero-conflict storage model**: device-sharded `inbox/YYYY-MM-DD/<agent>-<deviceId>.md`, deterministic `MEMORY.md` auto-rebuild on merge conflict, safe `.conflict-<deviceId>-<ts>.md` fork for curated conflicts, and `syncRole: "primary" | "replica"` with content-hash deduplication for `auto-promote`.
3. **Guided first-run init (`memory-sync.json`)**: bind existing private repo, create private `UniversalMemory-OrchestraKitCreated` via `gh repo create --private`, or explicitly choose `local-only`.
4. **Async non-blocking sync triggers**: detached `SessionStart` pull (8s timeout), debounced 30s push on `Stop`/`save`/`auto-promote`, Sidecar 15-minute bidirectional timer, and `orchestra_memory_sync` MCP tool.
5. **Cloud Agent 2-env-var bootstrap**: stateless containers configure `SHARED_MEMORY_REMOTE` + `SHARED_MEMORY_GIT_TOKEN` and run `team-memory.mjs sync bootstrap`.
