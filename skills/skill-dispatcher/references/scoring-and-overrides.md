# Subtask Scoring, Secret Checks, and Local Overrides

## Per-subtask scoring rules

Multi-deliverable requests are split into independent subtasks (`splitSubtasks`), and each subtask is scored separately against the catalog (`scoreSubtask`):

| Signal | Weight | Notes |
|---|---|---|
| Trigger or override keyword match | `+5` each | Word-boundary matching for English; substring matching for CJK |
| Category consistency | `+3` | Applied only when at least 1 trigger or keyword also matches |
| Skill name / acronym token match | `+2` | Matches hyphenated name segments (e.g. `prd`, `pptx`, `icd`) |
| Overlap / override preferred rule | `+4` | Resolves competing skills when local overrides specify an entry point |
| `frequent` tag (on-topic only) | `+3` | Granted **only** when `onTopic === true` (never boosts off-topic skills) |
| Active availability tie-breaker | `+1` | Prefers `active` over `host-available` or `extra-available` |
| Missing required env keys | `-2` | Penalizes skills whose required keys are unset; keyless alternatives rank ahead |

Generic filler words (`design`, `analysis`, `platform`, `system`, `tool`, `skill`, `agent`) are ignored during keyword scoring so broad terms do not create false positives.

## Secret-existence checks

- `extractRequiredKeys()` scans for uppercase environment variable names ending in `_API_KEY`, `_TOKEN`, `_APP_SECRET`, `_SECRET_KEY`, `_APPKEY`, or `_ACCESS_KEY`.
- Checks use `Boolean(env[key])` only. Secret values are **never** read, logged, or requested in chat.

## Local routing overrides (`~/.orchestra-kit/skill-routing-overrides.json`)

Users can keep personal preferred tables, overlap rules, exclusion rules, and target-bot hints outside the plugin source repository:

```bash
node <skill-dir>/scripts/skill-catalog.mjs import-rules --from /path/to/routing-index.md
```

- Stored in `~/.orchestra-kit/skill-routing-overrides.json` (survives plugin upgrades).
- If no candidate is on-topic (`noMatch: true`), complete the subtask with general capabilities and record the gap. If the same unmatched need recurs 3+ times, suggest authoring a new skill.
