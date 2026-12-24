---
name: skill-dispatcher
description: Unified skill discovery and subtask routing. Scans the host machine's installed skill directories before dispatching, decomposes multi-deliverable requests into a subtask DAG, scores and selects the best skill per subtask, and wires assigned skills into subagent briefs. Use whenever a task spans multiple deliverables, asks which skill to use, needs end-to-end orchestration, or runs inside orchestra-kit.
license: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial (see LICENSE and COMMERCIAL-LICENSE.md)
compatibility: Built for Antigravity, Claude Code, and Codex. Helper scripts require Node.js 22+ (24 or newer recommended).
metadata:
  version: "2.0.0-alpha.2"
---

# Skill Dispatcher

Scan what skills the host actually has, split multi-deliverable requests into concrete subtasks, match the best skill per subtask, and hand each worker its assigned skill instructions before execution.

| When you... | Read |
|---|---|
| need scan tiers, Junction deduplication, or opt-in extra roots | [references/catalog-schema.md](references/catalog-schema.md) |
| tune scoring, secret checks, overrides, or import a routing table | [references/scoring-and-overrides.md](references/scoring-and-overrides.md) |

## Workflow

1. **Ensure the capability catalog first.** Before routing or dispatching a multi-step task, run:
   ```bash
   node <this skill's directory>/scripts/skill-catalog.mjs ensure --root <project root> --json
   ```
   - Discovers skills dynamically across workspace, plugin, user global, shared (`~/.agents/skills`), companion host directories, and any user-configured extra roots (`config-roots --add <dir>` or `SKILL_CATALOG_EXTRA_DIRS`).
   - Reuses the cached catalog (`~/.orchestra-kit/skill-catalog.json`) when directories are unchanged; pass `--refresh` after installing or removing skills.
   - If `unscannedRoots` is non-empty due to sandbox boundaries, mention it once and offer a one-time refresh with user approval.

2. **Extract intent and constraints.** Identify the primary deliverable, secondary deliverables, audience, format, compliance/evidence requirements, and whether any step triggers external publishing, deletion, payment, or account changes (confirm those with the user first).

3. **Decompose into a subtask DAG.** Split the goal into 2 to 7 independently verifiable deliverables, marking serial dependencies and parallelizable branches. If only 1 obvious deliverable needs 1 obvious skill, skip the routing table and run it directly.

4. **Route each subtask separately.** Run:
   ```bash
   node <this skill's directory>/scripts/skill-catalog.mjs route --query "<user request>" --root <project root> --json
   ```
   (Or pass `--subtasks "subtask 1|subtask 2"` when you already decomposed the deliverables.)
   - Select one `primary` skill and one `fallback` skill per subtask.
   - Only on-topic candidates earn `frequent` priority; skills missing required env keys (`missingKeys`) fall back to keyless alternatives unless the user configures them.
   - For large cross-domain tasks in `orchestra-kit`, you can delegate Steps 1–4 to the read-only `team-skill-router` subagent (`flash` tier).

5. **Output the plan and wire `## Assigned Skill` into briefs.**
   - Present the subtask table (Subtask | Dependencies | Bot Layer/Tier | Assigned Skill | Deliverable).
   - When dispatching a subagent (via `orchestra-kit`), include the resolved `skillMdPath` (and `fullMdPath` if present) under `## Assigned Skill` in the brief, instructing the worker to read `SKILL.md` in full before acting rather than guessing from memory.
   - For `hub-available` / `host-available` / `extra-available` skills not auto-loaded into the active prompt context, explicitly pass their `SKILL.md` path so the worker reads and follows them via `read_file`.

6. **Fallback and summary.**
   - If `noMatch: true`, use general engineering/analysis capabilities and note `"no matching skill; completed with general method"`.
   - If a primary skill fails or lacks a dependency, switch to `fallback`.
   - In the final summary, list each subtask, the skill used (or fallback), and suggest creating a new skill if the same unmatched need recurs 3+ times.
