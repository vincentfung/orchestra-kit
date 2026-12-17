# Verification

Evidence beats assertion. Every card closes with something you ran.

## Ladder

1. **Mechanical**: the card's done-when command (build, test, lint, schema check). Exit code and the last lines of output are the evidence.
2. **Behavioral**: run the thing once the way a user would (start the server, hit the endpoint, open the file) when tests alone cannot show it works.
3. **Independent**: for risky or wide changes, a Reviewer who sees the goal and the diff but not the author's reasoning. The reviewer audits the tests first (do they test the right thing?), then runs them, then looks for risks outside the brief.
4. **Integration**: after merging cards, run the full check once.

## Review verdicts

Reviewers answer with one of:

- `PASS`: meets the goal, checks ran, no blocking findings.
- `REWORK`: list of blocking findings, each with file, evidence and the smallest fix.
- `ESCALATE`: needs a decision only the Director or the user can make.

Non-blocking suggestions are listed separately and never gate the card.

## Common traps

- Tests written by the same worker that wrote the code can pass while checking the wrong thing. Read them.
- A snapshot or fixture regenerated to match new output is not proof.
- "Works on my machine" claims need the command and its output.
- Do not let a worker run its own final acceptance for high-risk work.

## When checks cannot run

Say so plainly in the report: what was not run, why, and what risk that leaves.
