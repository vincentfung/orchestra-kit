# Orchestra Kit (Universal Edition) (`orchestra-kit`)

**English** · [简体中文](README.zh-CN.md) · **Version**: `2.0.0-alpha.2` · **Author**: `vincent` · **License**: `AGPL-3.0-only` (+ Section 7(b)) / Commercial Dual License (see [LICENSE](LICENSE), [COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md), and [NOTICE](NOTICE))

A clean-room, multi-host orchestration plugin (**Antigravity**, **Codex**, **Zcode**, and **DeepSeekHarness**) uniting four capabilities into a single zero-dependency Node.js (>= 22) codebase.

> **Historical 1.x archive**: Versions `1.0.0`–`1.3.0` remain preserved on branch `release/1.x` and tag `v1.3.0` under `MIT License with Commons Clause v1.0`. See [CONTRIBUTING.md](CONTRIBUTING.md) for the Hub-and-Spoke multi-host maintenance SOP.

<p align="center">
  <img src="docs/images/orchestra-architecture.jpg" width="32%" alt="Orchestra Kit coordinating subagents from the Director session" />
  <img src="docs/images/order-export-workflow.jpg" width="32%" alt="Parallel frontend/backend split with independent review" />
  <img src="docs/images/dispatch-panel-preview.jpg" width="32%" alt="Orchestra Dispatch live panel showing plan, bots, tools, and memory" />
</p>

1. **Bot Team Orchestration (`skills/orchestra-kit`, `skills/external-delegation`, `skills/team-handover`, `agents/`)**
   - Role- and tier-based delegation (`Director`, `Specialist`, `Worker`, `Reviewer`, `Liaison`, `External`) with four bundled subagents: `team-reviewer`, `team-reviewer-deep`, `team-liaison`, and `team-skill-router`.
   - File-lease task board (`scripts/board.mjs`) preventing overlapping concurrent edits and dependency cycles, plus bounded external CLI execution (`scripts/run-external.mjs`) for `agy`, `codex`, and `opencode`.

2. **Host-Adaptive Skill Dispatcher (`skills/skill-dispatcher`)**
   - Dynamically discovers installed skills across workspace roots, Antigravity plugins/globals, shared `~/.agents/skills`, companion host tools (`.claude/skills`, `.codex/skills`, `.workbuddy/skills`, `.cursor/skills`, `.grok/skills`, `.opencode/skills`), and user-configured extra roots.
   - Deduplicates links/junctions into `~/.orchestra-kit/skill-catalog.json`, scores candidates per subtask, checks key presence without reading secret values, and wires `## Assigned Skill` into briefs.

3. **Universal Cross-Agent Shared Memory (`skills/team-memory` + `hooks.json`)**
   - Plain Markdown store at `~/.agents/memory/` (`$SHARED_MEMORY_DIR`) readable across Antigravity, Claude Code, Codex, WorkBuddy, Cursor, and Grok Bot.
   - Single-writer curated records with secret blocking and multi-bot `inbox/` proposals (`propose`), plus default-enabled `SessionStart` and `Stop` hooks configurable via `team-memory.mjs hooks-config`.

4. **Right-Hand Live Dispatch Overview Panel (`sidecars/dispatch-monitor/` + `lib/dispatch-hub/`)**
   - Real-time overview of plan steps, active/finished bots, tool call timelines, board cards, assigned skills, token/cache usage, and shared-memory counts.
   - Runs natively in Antigravity's right-hand Auxiliary Pane (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`) as the **Orchestra Dispatch** tab, or standalone on `127.0.0.1` via `npm run panel` for any host/browser.

## Coexistence & Anti-Overlap Design

`Orchestra Dispatch` is intentionally isolated from other installed Antigravity plugins (including `agy-powertools`):
- **Native Aux Pane isolation**: Registered through documented `sidecars/dispatch-monitor/sidecar.json` and rendered inside the host's own Auxiliary Pane split/tab container (`[Orchestra Dispatch](sidecar://orchestra-kit/dispatch-monitor/)`) — zero Electron/DOM patching, zero `position: fixed` overlap, and zero changes to other plugins' files or settings.
- **Visual distinction & theme alignment**: Uses a teal accent header (`--st-accent: #14b8a6`) and scoped `.st-*` / `data-st-dispatch-root` selectors while inheriting Antigravity's theme CSS variables (`--background`, `--foreground`, `--card`, `--border`, `--muted-foreground`, `--success`, `--warning`, `--error`).

## Commands

```bash
# Run static checks
npm run check

# Run unit & integration tests
npm test

# Build bundle into dist/orchestra-kit/
npm run build

# Build and install into ~/.gemini/config/plugins/orchestra-kit/
npm run install:agy

# Start the Dispatch Panel standalone for any agent or browser
npm run panel
```

## Uninstall

Remove `~/.gemini/config/plugins/orchestra-kit/` (or disable it in Antigravity's plugin settings). Runtime caches live separately under `~/.orchestra-kit/` and shared memory stays untouched under `~/.agents/memory/`.
