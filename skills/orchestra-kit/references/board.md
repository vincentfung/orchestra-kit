# Team board

The board is a small JSON file that holds the task cards for the current job. It is the shared truth between the Director, the workers and the Orchestra Dispatch panel.

Default location: `<project>/docs/agent-team/board.json` (override with `--file`).

## Commands

Run from this skill's directory: `node ../../scripts/board.mjs <command>`.

| Command | Purpose |
|---|---|
| `init [--goal "<text>"]` | create the board |
| `add --title "<t>" [--role worker] [--tier standard] [--deps T1,T2] [--files a,b] [--done-when "<cmd>"]` | add a card, prints its id |
| `start <id> [--owner <name>]` | mark doing; refuses if its file lease overlaps another active card |
| `update <id> [--status todo\|doing\|review\|done\|blocked] [--note "<t>"] [--owner <name>]` | change a card |
| `list [--json]` | print the board |
| `check` | report lease conflicts and dependency cycles |

Every write also publishes a `board.snapshot` event, so the panel updates within a second.

## Card fields

`id`, `title`, `status`, `role`, `tier`, `owner`, `deps`, `files` (the lease), `doneWhen`, `notes`, `createdAt`, `updatedAt`.

## Lease rule

Two cards in `doing` or `review` may not list the same file. Directory entries (ending in `/`) cover everything beneath them. Finish or hand back a card before another takes its files.

## Keep it small

One line per note. Move long reasoning into the brief or the report, not the board.
