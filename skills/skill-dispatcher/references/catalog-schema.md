# Skill Catalog Schema and Host Discovery

`scripts/skill-catalog.mjs` discovers installed skills dynamically from the host machine's standard directories without hardcoding personal drive letters or machine-specific paths.

## Discovery order and availability tiers

| Priority | Standard Directory | `sourceTier` | `availability` |
|---|---|---|---|
| 1 | `<projectRoot>/.agents/skills`, `.agent/skills`, `.claude/skills`, `.codex/skills` | `workspace` | `active` |
| 2 | `<home>/.gemini/config/plugins/<plugin>/skills` (enabled plugins only) | `plugin:<name>` | `active` |
| 3 | `<home>/.gemini/config/skills` | `agy-user` | `active` |
| 4 | `<home>/.agents/skills` | `agents-shared` | `active` |
| 5 | `<home>/.gemini/antigravity/builtin/skills` + companion host skill roots (`.claude/skills`, `.codex/skills`, `.workbuddy/skills`, `.cursor/skills`, `.grok/skills`, `.opencode/skills`) | `<host>-user` / `agy-builtin` | `active` (Antigravity builtin) or `host-available` |
| 6 | Opt-in extra roots (`--extra-root`, `SKILL_CATALOG_EXTRA_DIRS`, `SKILLS_HUB_DIR`, or `~/.orchestra-kit/skill-catalog-config.json`) | `extra-root` | `extra-available` |

## Junction and symlink deduplication

- On Windows and POSIX, shared skill folders are often linked across multiple agent directories via Junctions or symlinks.
- `scanSkills()` resolves each skill directory with `fs.realpathSync()` and deduplicates by resolved target path, keeping the highest-priority `availability` and recording every `sourceTier` in `sources[]`.
- Scanning is strictly read-only; it never modifies, moves, or deletes any skill directory.

## Caching and sandbox behavior

- Cached catalogs live outside git under `$ORCHESTRA_KIT_HOME` (default `~/.orchestra-kit/`):
  - `skill-catalog.json` (structured index + directory fingerprint)
  - `skill-catalog.md` (human-readable summary)
- `ensure` reuses the cache when the root directory fingerprint (existing directories, entry counts, and mtimes) matches and the age is within `--max-age-hours` (default `24`).
- If a directory outside the workspace sandbox returns `EPERM` or `EACCES`, it is skipped gracefully and reported under `unscannedRoots[]`.
