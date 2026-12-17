# Roles and model strength

A **role** is a set of responsibilities and decision rights. A **tier** is how strong (and costly) the model is. Pick them separately: a liaison is a cheap model in a coordinating role, while a worker on risky code may need a strong one.

## Roles

| Role | Who | Owns | Must not |
|---|---|---|---|
| Director | the main session | goal, split, contracts, integration, commits, the final report | outsource its own judgment |
| Specialist | strong subagent | detailed design, hard debugging, acceptance of high-risk work | edit outside its card |
| Worker | standard or fast subagent | implementing and testing one card inside its lease | widen scope, talk to the user |
| Reviewer | `team-reviewer`, `team-reviewer-deep` | independent read-only review and running the checks | modify files |
| Liaison | `team-liaison` (fast model) | starting an external CLI job, waiting, collecting its output, running mechanical checks | judge design quality |
| External | another vendor's CLI agent | bulk, well-specified work | receive secrets or ambiguous goals |

## Tiers

Use abstract tiers in plans; map them to real models at dispatch time.

| Tier | Use for | Antigravity `Model` argument |
|---|---|---|
| strong | design, risky changes, deep review, arbitration | `pro` |
| standard | normal implementation and tests | `inherit` |
| fast | search, mechanical edits, liaison duty, first-pass triage | `flash` |
| lite | polling, formatting, log collection | `flash_lite` |

## Picking a flow per card

- **Trivial** (one file, obvious fix): Director does it.
- **Routine**: Worker (standard) then Director verifies.
- **Risky or wide** (money, permissions, data, many files, public interfaces): Specialist designs, Worker implements, Reviewer (deep) audits, Director integrates.
- **Bulk and mechanical** (translations, snapshot backfills, renames at scale): External via a Liaison, then Reviewer spot-checks.

When in doubt, move one step up the list.
