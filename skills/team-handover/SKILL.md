---
name: team-handover
description: Leave multi-step work in a state that another agent or a later session can resume in minutes. Use before a session may end or be compacted, when handing work to another agent, when taking over unfinished work, or when the user states a decision or preference that should outlive the session.
license: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial (see LICENSE and COMMERCIAL-LICENSE.md)
metadata:
  version: "2.0.0-alpha.2"
---

# Team handover

Chat history is not a handover. Write state into the project so the next agent needs nothing else.

## What to record

Keep one file, `docs/agent-team/HANDOVER.md`, with these sections (replace, do not append forever):

1. **Goal**: one paragraph.
2. **State**: what is done, what is in flight (card ids from the board, the bot or external job running each), what is untouched.
3. **Decisions**: each with the reason; mark which the user made.
4. **Next steps**: ordered, each small enough to start without asking.
5. **Open questions**: for the user, batched.
6. **How to verify**: the commands that prove the current state.

## Procedure

1. Run `node ../../scripts/board.mjs list` and copy card status into State.
2. List any running external jobs from `docs/agent-team/runs/`.
3. Write or refresh HANDOVER.md; keep it under about 80 lines.
4. Preferences and decisions that should outlive this project go to shared memory through `team-memory` (`propose`), not into HANDOVER.md.
5. Tell the user where the file is.

## Taking over

Read HANDOVER.md and the board first. Run the verify commands before trusting the State section. Fix anything stale, then continue.
