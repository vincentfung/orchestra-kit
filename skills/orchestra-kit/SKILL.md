---
name: orchestra-kit
description: Run multi-step work as a small team of bots. Use when a task has several deliverables, touches many files, needs an independent review, or should be split across subagents and external CLI agents. Covers roles, task cards, delegation briefs, verification by command, escalation to the user, and the live Orchestra Dispatch panel.
license: MIT with Commons Clause v1.0 (see LICENSE)
compatibility: Written for Antigravity; the method is host-neutral. Helper scripts need Node.js 22 or newer.
metadata:
  version: "2.0.0-alpha.1"
---

# Orchestra Kit

You are the **Director**: the one main session that owns the outcome. You split the work, hand pieces to other bots, check what comes back with commands (not opinions), and report once.

Do small jobs yourself. Reach for a team only when the work has two or more independently checkable deliverables, spans many files, carries real risk, or needs a second pair of eyes.

| Need | Read |
|---|---|
| Who does what, and which model strength fits | [references/roles.md](references/roles.md) |
| Writing a brief a worker can act on without guessing | [references/brief-template.md](references/brief-template.md) |
| Proving work is done | [references/verification.md](references/verification.md) |
| Tracking tasks and leases on the shared board | [references/board.md](references/board.md) |
| Antigravity specifics (subagent tool, models, the panel) | [references/host-antigravity.md](references/host-antigravity.md) |

## Flow

1. **Frame.** Restate the goal, the audience, and what "done" means in one short paragraph. Surface anything destructive, public, paid, or account-changing; those need the user's yes before any bot touches them.
2. **Recall.** Run `team-memory` `slice` for the task so stored preferences and decisions shape the plan.
3. **Split.** Break the goal into 2 to 7 deliverables that can each be verified alone. Mark which depend on which. Use the `skill-dispatcher` skill to scan installed skills and pick one primary and one fallback skill per deliverable. For a wide request, hand steps 2 and 3 to the `team-skill-router` agent.
4. **Card.** Put every deliverable on the board (`scripts/board.mjs add`), with an owner role, the files it may change (its lease), and a done-when command. The board is what the Orchestra Dispatch panel shows.
5. **Delegate.** Write one brief per card and start the worker. Run cards with disjoint file leases in parallel; run overlapping ones in sequence.
6. **Verify.** When a worker reports, run its done-when command yourself. For risky or wide changes, add an independent `team-reviewer` (or `team-reviewer-deep`) that has not seen the worker's reasoning.
7. **Integrate.** Merge, resolve conflicts, rerun the full check once, and update the board.
8. **Report.** One summary: what shipped, the evidence, what was skipped and why, and every open question for the user, asked together.

## Rules that keep the team honest

- **One owner per file.** A file belongs to one card at a time. The board rejects overlapping leases between active cards.
- **Contract first.** If two cards share an interface (a function signature, a JSON shape), write that contract in the board notes before either card starts.
- **Briefs are self-contained.** A worker has none of your context. Give it goal, inputs, owned files, the done-when command, and what it must not touch.
- **Workers never talk to the user.** They return results to you. You decide what the user sees.
- **Trust commands, not claims.** "Tests pass" counts only if you saw the command and its exit code.
- **Cap rework.** Allow one focused rework round per card. A second failure means you take over or escalate.
- **Stop for the user once.** Collect ambiguities during the run and ask them in one batch at the end, unless a step is irreversible.

## Making the work visible

Keep the plan current with the host's native task list (in Antigravity, `update_steps` and `update_focus`) and with the board. The `dispatch-monitor` sidecar turns both, plus tool calls and bots, into a live overview. Offer it once per session as a link: `[Orchestra Dispatch](sidecar://orchestra-kit/dispatch-monitor/)`.

## Related skills

- `skill-dispatcher`: scan installed skills and route subtasks.
- `team-memory`: read and propose shared memory.
- `external-delegation`: send bulk, well-specified work to another vendor's CLI agent.
- `team-handover`: leave the project in a state anyone can resume.
