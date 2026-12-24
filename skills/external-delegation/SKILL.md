---
name: external-delegation
description: Hand well-specified bulk work (translations, mechanical refactors, test backfills, second-opinion reviews) to another vendor's CLI agent such as agy, Codex or OpenCode, through a small runner that captures output, enforces a timeout and reports the job to the Orchestra Dispatch panel. Use when the Director decides a card is cheap to specify and expensive to type.
license: AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial (see LICENSE and COMMERCIAL-LICENSE.md)
compatibility: Needs Node.js 22 or newer and the target CLI already installed and signed in by the user.
metadata:
  version: "2.1.0-alpha.1"
---

# External delegation

External agents are cheap labour for work that is easy to specify and tedious to do. They are not teammates: they see only the brief, they get no secrets, and their output is untrusted until you verify it.

## Outsourcing gate

Delegate only if **all** hold:

1. The goal fits in one self-contained brief, with exact files and a done-when command.
2. A wrong result is cheap to detect (tests, schema check, diff review).
3. The files involved contain nothing confidential that the vendor should not see.
4. The user has the CLI installed and signed in. You never sign in for them.

Otherwise keep the work in-house.

## Steps

1. **Probe** what is available:
   `node ../../scripts/run-external.mjs probe`
   It lists which of `agy`, `codex`, `opencode` (and any `--also <name>`) are on PATH with their version output. Check each CLI's own `--help` for the non-interactive flags before building a command line; flags change between releases.
2. **Write the brief** to a file using the orchestra-kit brief template. Put it under `docs/agent-team/briefs/`.
3. **Run** it:
   `node ../../scripts/run-external.mjs run --name <label> --cwd <project> --prompt-file <brief> --timeout 900 -- <cli> <non-interactive flags...>`
   The prompt is passed on stdin. Output and timing go to `<cwd>/docs/agent-team/runs/<label>.log`. The job appears in the panel as a bot named `<label>`.
4. **Liaison.** For long jobs, start a `team-liaison` agent to run, wait and collect, so the Director stays free.
5. **Verify.** Run the done-when command yourself. For anything risky, add a `team-reviewer`. Never merge unreviewed output into files you do not own.

## Safety

- Run external agents in a branch or worktree when they may edit files.
- Prefer read-only or sandboxed modes for reviews.
- Do not pass tokens, keys or personal data in briefs or environment variables; the runner passes through only `PATH`, `HOME`-style locations and variables you list with `--env NAME`.
- Respect each vendor's usage terms; do not script bulk calls beyond what the user's plan allows.

See [references/profiles.md](references/profiles.md) for per-CLI notes.
