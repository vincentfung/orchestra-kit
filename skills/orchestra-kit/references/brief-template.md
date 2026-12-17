# Brief template

A worker starts with nothing but the brief. Fill every section; delete none. Keep it under about 60 lines.

```markdown
# Task <id>: <short title>

## Goal
One or two sentences: the outcome, not the method.

## Context
Only what is needed: relevant paths, the interface contract, decisions already made.

## Owned files
- path/one
- path/two
Do not edit anything else. If you need another file, stop and report.

## Assigned skill
Path to the SKILL.md chosen by skill-dispatcher (read it fully before acting), or "none".

## Done when
- Command: `<exact command>`
- Expected: exit code 0 and <observable result>

## Constraints
- No new dependencies unless listed here.
- No network calls, no destructive commands, no secrets in output.
- Do not talk to the user; return results to the Director.

## Report format
1. What changed (file list)
2. Command output proving done-when (tail only)
3. Anything surprising or unfinished
```

## Tips

- Name the files; do not say "the config".
- Give the failing example when fixing a bug.
- State the tier you chose and why in the board notes, not in the brief.
- For a Reviewer, send the diff location and the original goal, not the author's reasoning.
