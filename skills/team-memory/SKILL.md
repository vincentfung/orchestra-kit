---
name: team-memory
description: Universal cross-agent and cross-team shared Markdown memory manager (~/.agents/memory). Recall user preferences and prior decisions before tasks, slice relevant memory context into subagent briefs, collect bot memory proposals safely in inbox/, save curated records without secrets, consolidate inbox logs, and tune SessionStart/Stop memory hooks.
license: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial (see LICENSE and COMMERCIAL-LICENSE.md)
compatibility: Built for Antigravity, Claude Code, and Codex; interoperable with WorkBuddy, Cursor, and Grok Bot via ~/.agents/memory. Helper scripts require Node.js 22+ (24 or newer recommended).
metadata:
  version: "2.0.0-alpha.2"
---

# Team Memory (Universal Cross-Agent & Cross-Team Shared Memory)

Give the director, every subagent, and every external coding agent a single plain-Markdown memory store (`~/.agents/memory`, override via `$SHARED_MEMORY_DIR`) while keeping curated writes safe and conflict-free.

| When you... | Read |
|---|---|
| separate shared memory from repo state & configure hooks | [references/memory-boundaries.md](references/memory-boundaries.md) |
| consolidate `inbox/` logs into curated memory | [references/consolidation.md](references/consolidation.md) |

## Core rules

1. **Recall before non-trivial work.** Read `MEMORY.md` (`team-memory.mjs index`) or search (`team-memory.mjs search --query "<keywords>"`) before planning. Treat memory as historical evidence; current user instructions and repository rules always win on conflict.
2. **Slice context for team bots.** When dispatching subagents via `orchestra-kit`, generate a compact brief section instead of sending the whole memory store:
   ```bash
   node <this skill's directory>/scripts/team-memory.mjs slice --task "<subtask>" --project "<repo>"
   ```
3. **Single-writer curated layer; multi-bot proposals.** Subagents and external agents never edit `MEMORY.md` or curated files directly. They return memory candidates in their report (or append to `inbox/` via `propose --agent <name> --role <role> --note "..."`). Only the Director promotes verified items via `save`.
4. **Never store secrets.** API keys, tokens, passwords, full chat logs, and transient progress never enter memory. `save` rejects secret patterns; `propose` redacts them.
5. **Default-enabled, user-tunable hooks.** Root `hooks.json` runs `SessionStart` (auto-init + index reminder) and `Stop` (redacted summary capture to `inbox/`) by default. Tune anytime with `team-memory.mjs hooks-config`.
