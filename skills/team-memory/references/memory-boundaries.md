# Memory Boundaries and Cross-Agent Sharing

`team-memory` separates durable personal/cross-agent memory from project repository state and local tool caches so every coding agent and team bot shares knowledge cleanly without polluting git or overwriting another worker's edits.

## Three storage tiers

| Tier | Default Location | Holds | Never Holds |
|---|---|---|---|
| **Tier 1: Universal Shared Memory** | `~/.agents/memory/` (`$SHARED_MEMORY_DIR`) | Cross-project user preferences (`user`), behavioral corrections (`feedback`), project pointers (`project`), durable references (`reference`), untrusted raw proposals (`inbox/`), archived logs (`archive/`) | Secrets, tokens, passwords, full transcripts, transient progress |
| **Tier 2: Project Repository State** | `<repo>/AGENTS.md` + `docs/agent-team/` | Project rules, task cards, ADRs, progress snapshots, handover records | Machine-local paths, private quotas, cross-project personal preferences |
| **Tier 3: Machine Runtime Cache** | `~/.orchestra-kit/` + `<repo>/.agent-team/` | Compute & quota plans, cached `skill-catalog.json`, `skill-routing-overrides.json`, `memory-hooks.json` | Project source code or conversation transcripts |

## Cross-agent & cross-team interoperability

Because Tier 1 uses the standard plain-Markdown layout (`MEMORY.md` + `user/` + `feedback/` + `project/` + `reference/` + `inbox/` + `archive/`), it is directly shared across:
- **Antigravity** (via this plugin's skills and lifecycle hooks)
- **Claude Code, Codex, WorkBuddy, Cursor, Grok Bot, ZCode, Kimi Code** (all reading/writing `~/.agents/memory/`)
- **All team bots** (Specialist, Worker, Reviewer, Liaison, External):
  - **Single-writer curated layer**: Only the Director (or explicit user consolidation) writes curated records and `MEMORY.md`.
  - **Read-only brief injection**: Workers receive relevant memory slices via `team-memory.mjs slice` in `## Shared Memory Context`.
  - **Bot proposals**: Any bot or external agent can safely append concise proposals via `team-memory.mjs propose --agent <host> --role <role> --note "..."` into `inbox/`.

## Adjusting Antigravity lifecycle hooks (`memory-hooks.json`)

Root `hooks.json` enables `SessionStart` (`hook-session-start.mjs`) and `Stop` (`hook-stop-capture.mjs`) by default. Customize behavior at any time without editing plugin files:

```bash
node <skill-dir>/scripts/team-memory.mjs hooks-config --show
node <skill-dir>/scripts/team-memory.mjs hooks-config --session-start off
node <skill-dir>/scripts/team-memory.mjs hooks-config --stop-capture off
node <skill-dir>/scripts/team-memory.mjs hooks-config --min-steps 4
```
