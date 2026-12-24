# Contributing & Multi-Host Maintenance SOP (Hub-and-Spoke)

**Orchestra Kit (Universal Edition)** supports multiple agent hosts (**Antigravity**, **Codex**, **Zcode**, and **DeepSeekHarness**) from one zero-dependency Node.js (>= 22) source repository.

To keep host-specific iteration fast while preventing cross-host regressions, all contributors and AI coding agents **must** follow this **Hub-and-Spoke** workflow.

---

## 1. Ownership Matrix (Hub vs Spoke)

| Layer | Owner | Allowed Paths to Edit Directly | Responsibility |
| --- | --- | --- | --- |
| **Spoke (Host Adapter)** | **The corresponding host agent** (e.g. Codex, Zcode, DSH, Antigravity) working in a dedicated branch/worktree of this source repo | `lib/adapters/transcripts/<host>.mjs`<br>`targets/<host>.mjs`<br>`tests/adapter-<host>.test.mjs` | Reproduce live issues, capture redacted log samples, add failing unit tests, and fix host-specific parsing/build logic |
| **Hub (Shared Core)** | **Director / Coordinator** | `lib/dispatch-hub/*`<br>`lib/mcp/server.mjs`<br>`scripts/*`<br>`targets/common.mjs`<br>`lib/dispatch-hub/panel.html`<br>Cross-host integration tests | Maintain shared event schemas, panel security, Antigravity proxy compatibility, MCP framing, installer logic, releases, and cross-host regression verification |

When a host agent discovers a bug in the **Hub layer**, it should **stop before editing shared core files** and deliver a diagnostic report + redacted sample + minimal failing test case so the Director can fix it cleanly for every host.

---

## 2. Four Iron Rules

1. **Never hot-edit installed plugin caches.** Always edit inside the source repository — never modify files under:
   - `~/.gemini/config/plugins/orchestra-kit/`
   - `~/.codex/plugins/cache/...`
   - `~/.zcode/cli/plugins/cache/...` or `~/.zcode/plugin-workspace/...`
   - `~/.dsh/profiles/.../node_modules/dsh-plugin-orchestra-kit/`  
   Reinstalling via `scripts/install.mjs` will overwrite any cache edits.
2. **Respect clean-room & zero-dependency boundaries.** Zero third-party runtime npm dependencies, zero personal filesystem paths, zero secret/token literals, and preserve Antigravity proxy compatibility (`sidecar.internal` + token, `GET /preload.js`).
3. **Preserve licensing & attribution.** Keep SPDX headers (`AGPL-3.0-only OR LicenseRef-OrchestraKit-Commercial`), `Copyright (c) 2026 vincent`, and the Dispatch Panel attribution footer intact (see [LICENSE](LICENSE) and [COMMERCIAL-LICENSE.md](COMMERCIAL-LICENSE.md)).
4. **Never push directly or bypass the 3-step verification gate.** Run sequentially (do not run `build.mjs` and `node --test` in parallel):
   ```sh
   node scripts/check-bundle.mjs
   node scripts/build.mjs --target all --skip-tests
   node --test tests/*.test.mjs
   ```

---

## 3. Host Bug Report / Diagnostic Template

Copy this structure when handing a Hub or cross-host issue back to the Director:

```markdown
- **Host & Version**: e.g., Codex CLI 0.174.0 / Desktop 0.179.0-alpha.5.1
- **Layer**: Spoke (`<host>` adapter) | Hub (shared core)
- **Symptom & Expected Behavior**: concise comparison
- **Root Cause & File/Line**: exact source location (not cache path)
- **Redacted Log Sample / Reproduction**: minimal JSONL or command
- **Suggested Test / Assertion**: failing unit test case
```

---

## 4. 中文要点摘要

- **Spoke（各宿主适配层）**：对应宿主 Agent 可在源码仓独立分支/worktree 中直接维护本宿主的 `lib/adapters/transcripts/<host>.mjs`、`targets/<host>.mjs` 与 `tests/adapter-<host>.test.mjs`。
- **Hub（共享核心层）**：`lib/dispatch-hub/*`、`lib/mcp/server.mjs`、`scripts/*`、`targets/common.mjs`、`panel.html` 由主控 Director 统一修改，宿主 Agent 仅提交根因报告、脱敏样本与失败单测，避免跨宿主回归。
- **严禁直接热改插件安装缓存**；所有改动必须顺序通过 `check-bundle.mjs` → `build.mjs --target all --skip-tests` → 全量 `node --test tests/*.test.mjs` 三步门禁。
