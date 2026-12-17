# CLI profiles

Always confirm flags with `<cli> --help`; the lines below describe intent, not guaranteed syntax.

| CLI | Typical non-interactive entry | Notes |
|---|---|---|
| `agy` | a print or ACP mode of the Antigravity CLI | Good for second opinions from a different model family. Check `agy --help` for the headless option. |
| `codex` | `codex exec` style one-shot run | Reads the prompt from stdin or an argument; use a read-only sandbox for reviews. |
| `opencode` | `opencode run` style one-shot run | Pick the model explicitly with its own flag. |

## Runner behaviour

- Spawns the program directly (no shell), except on Windows where `.cmd` and `.bat` shims run through `cmd.exe`.
- Writes stdin from `--prompt-file`, then closes it.
- Kills the process tree on timeout and exits with code 124.
- Appends `bot.start` and `bot.end` events to the dispatch store, keyed by `ANTIGRAVITY_CONVERSATION_ID` when set.
- Exit code mirrors the child's code; `0` means the process finished, not that the work is correct.

## Evidence to keep

The log file holds the command line (secrets stripped), duration, exit code and the tail of output. Link it from the board card note.
