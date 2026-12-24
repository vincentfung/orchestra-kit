# Antigravity notes

## Starting a bot

Use the `invoke_subagent` tool. Arguments that matter:

- `TypeName`: `self` (same tools as you), `research` (read-only), or one of this plugin's agents (`team-reviewer`, `team-reviewer-deep`, `team-liaison`, `team-skill-router`).
- `Role`: a distinct two-to-five word title. The Orchestra Dispatch panel shows it.
- `Model`: `inherit`, `pro`, `flash`, or `flash_lite` (see roles.md for the tier mapping).
- `Workspace`: `inherit`, or `share`/`branch` when a worker edits files in parallel with others.
- `Prompt`: the brief.

Subagents report back by message when they finish or get blocked. Do not poll; end your turn or do other work and wait for the notification.

## Browsing

Pages that need a real browser go to the `browser` agent, not to a worker with a shell.

## Plan visibility

`update_steps` shows a checklist (send the full list each time). `update_focus` sets the one-line headline. The dispatch panel reads both from the conversation transcript, so keep them current.

## The panel (Mandatory)

**Always surface `[Orchestra Dispatch](sidecar://orchestra-kit/dispatch-monitor/)` immediately whenever Orchestra Kit is used on a task.** It lists the plan, running and finished bots, tool calls, token use and shared-memory state. It only reads local files and never changes the project.

Check that it is up: the sidecar is listed under the plugin in Antigravity settings. If it is off, tell the user instead of emitting a dead link.

## Hooks

`SessionStart` loads a shared-memory summary; `Stop` saves a redacted session note to the memory inbox. Both are switchable with `team-memory hooks-config`.
