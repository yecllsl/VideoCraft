# HTTP-only MCP Surface Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Remove the stdio MCP server and all per-harness registration shims so the service exposes exactly one MCP entry point (Streamable HTTP), without changing the 11 remote tools' contract.

**Architecture:** Server code lives in the dev checkout `/root/projects/videocraft`; the client workspace only holds configs, skills and records. The stdio module in `mcp/videocraft_mcp/__init__.py` is cleared to a package marker (the HTTP side imports `videocraft_mcp.tools`, so the package must exist); the CLI `mcp` subcommand becomes HTTP-only, and compose/systemd templates drop their `--transport` argument. Harness registration files are deleted, then client-side docs/configs are converged, then the test environment is rebuilt and live-accepted.

**Tech Stack:** Python 3.11, mcp SDK v2 (`MCPServer` / `streamable_http_app`), uvicorn, docker compose (four services), static Bearer (ADR-0001), local Markdown issue tracker.

**Spec:** `.scratch/videocraft-http-only/01-http-only-mcp-surface-spec.md`

## 术语速查（执行 agent 零领域背景时先读）

- **HTTP 入口**：服务端对外提供 MCP 工具面的唯一入口（Streamable HTTP，局域网 URL + Bearer 注入）；本地 stdio 入口与按 harness 分别注册的薄壳已移除（ADR-0005）。
- **worker 池**：按 kind 分组的常驻 worker 容器组（encode / asr），任务的执行隔离边界与并发单元；本次不改其拓扑（ADR-0004）。
- **worker_id**：任务归属标识（节点 + 池），心跳 / 锁 / 孤儿恢复的边界；本次不改。
- **契约编辑源**：`docs/agents/editing-mcp-capability-matrix.md`，唯一可编辑的工具契约正文；插件内同名文件是只读随包副本，发布前须逐字一致。
- **验收边界**：live 验收在测试环境经 HTTP MCP 工具面执行；开发 checkout 只做代码级验证，无常驻服务。

## Global Constraints

- Both server checkouts are clean at `fb55a06` (full SHA `fb55a0673585f4a14ab92983e11acf144d0e46e8`); work in an isolated worktree, do not pollute dev `main`.
- Remote 11 tools' signatures, timeouts, error codes, field types and `nas://` URI constraints are **unchanged** (zero edits).
- ADR-0001 static Bearer semantics and ADR-0004 four-service topology are unchanged; only the mcp command's arguments change.
- Keep root `skills/` (the sole skills source) and `videocraft_core` tasks (CLI still calls them).
- Keep "harness-agnostic" positioning in `pyproject.toml` and AGENTS.md — it describes skills/docs, not MCP transports.
- Historical design/review docs keep their stdio mentions; only live/current docs are converged.
- Host-level steps (image rebuild, compose up, test-env switch) require an explicit report to the user and approval **before execution**, with rollback path stated.
- Remote execution convention: wrap whole `ssh` command in single quotes in PowerShell; inner bash double quotes stay literal. For multi-line Python, write a local temp file, pipe via `Get-Content -Raw -Encoding UTF8 '<file>' | ssh ZZZ.Video 'python3 -'`, then delete the temp file. Never here-doc.
- Version consistency assertion A9 compares **full 40-character commit SHA, exact** (not minor/patch tolerance).

## Review Focus

- **An import chain breaks after clearing `videocraft_mcp/__init__.py`**: the HTTP service imports `videocraft_mcp.tools` via `remote.py`; the package marker must remain present and the Dockerfile import smoke must still pass (Task 1 verification).
- **A stale registration points at a deleted script**: the client user-level MCP config still lists disabled `videocraft-development` invoking `scripts/videocraft-mcp`; Task 3 must remove it and verify the JSON shape (A6).
- **A hidden `--transport` reference survives in a template**: both compose and the legacy systemd unit carry it; Task 1 must grep both (A5), not just compose.
- **The capability matrix and its bundled copy drift**: editor source and plugin copy must be byte-identical after the local-column removal (A7).
- **Live acceptance regresses silently after the image rebuild**: Task 4 must re-run `accept-remote` (12/12) and compare the `tools/list` name set against the pre-change baseline of 11 tools (A8), plus triple-check the 40-char SHA (A9).

---

### Task 1: MCP entry becomes HTTP-only

**Ticket:** 02 (`02-mcp-entry-http-only.md`) — Spec assertions A1, A2, A3, A5.

**Files:**
- Modify: `/root/projects/videocraft/mcp/videocraft_mcp/__init__.py` (clear to package marker)
- Delete: `/root/projects/videocraft/mcp/videocraft_mcp/__main__.py`
- Delete: `/root/projects/videocraft/scripts/videocraft-mcp`
- Modify: `/root/projects/videocraft/videocraft_core/cli.py:98-115`, `:187-189`
- Modify: `/root/projects/videocraft/tests/test_remote_protocol.py:6`, `:165-183`
- Modify: `/root/projects/videocraft/deploy/docker-compose.yml:39-40`
- Modify: `/root/projects/videocraft/deploy/videocraft-mcp.service:11`

**Interfaces:**
- Consumes: existing `videocraft_mcp.remote.serve(rc, *, cfg)` and `RemoteConfig.from_raw(cfg.merged_raw, cfg.root)` signatures (unchanged).
- Produces: `mcp` CLI subcommand with no `--transport` argument; `videocraft_mcp` remains an importable package whose only content is the package marker.

**ADR constraint:** 遵循 ADR-0005（唯一 HTTP 入口，不得替换方案）、ADR-0001（静态 Bearer 语义不变）、ADR-0004（四服务拓扑与 worker 池不变）。

- [ ] **Step 1: Write the failing verification script (RED)**

Create a local temp Python script that asserts, against the dev checkout via local filesystem (script runs on the remote through stdin), the post-change state:
- `not (root/"mcp/videocraft_mcp/__main__.py").exists()`
- `not (root/"scripts/videocraft-mcp").exists()`
- `"stdio" not in (root/"videocraft_core/cli.py").read_text()`
- `"--transport" not in (root/"deploy/docker-compose.yml").read_text()`
- `"--transport" not in (root/"deploy/videocraft-mcp.service").read_text()`
- `"stdio" not in (root/"tests/test_remote_protocol.py").read_text()`

Run it via `Get-Content -Raw -Encoding UTF8 '<temp.py>' | ssh ZZZ.Video 'python3 -'`.
Expected: FAIL — assertions on existing stdio entry still true.

- [ ] **Step 2: Clear the stdio module to a package marker**

Replace the entire body of `mcp/videocraft_mcp/__init__.py` with a one-line docstring stating the package exists for the HTTP server's `videocraft_mcp.tools` import. Do not delete the file; do not re-export anything.

- [ ] **Step 3: Delete the stdio entry point and shim**

Remove `mcp/videocraft_mcp/__main__.py` and `scripts/videocraft-mcp`. No other file references them after Task 1 step 4.

- [ ] **Step 4: Make the CLI `mcp` subcommand HTTP-only**

In `videocraft_core/cli.py`: delete the `if args.transport == "stdio": ...` branch from `_cmd_mcp` (the function then starts at `try: rc = RemoteConfig.from_raw(...)`); change the `mcp` subparser help to describe HTTP-only startup and remove the `sp.add_argument("--transport", ...)` line. Keep the `--noop` argument and the `args.cmd == "mcp"` dispatch unchanged.

- [ ] **Step 5: Remove the stdio integration test**

In `tests/test_remote_protocol.py`: delete the `from pathlib import Path` import (line 6, comment included) and the whole `test_stdio_still_lists_twelve_tools` function (lines 165–183). Leave all other tests untouched.

- [ ] **Step 6: Simplify the deployment templates**

In `deploy/docker-compose.yml`, collapse the two-line `command:` into `command: [".venv/bin/python", "-m", "videocraft_core.cli", "mcp"]`. In `deploy/videocraft-mcp.service`, change `ExecStart` to `ExecStart=@ROOT@/scripts/videocraft mcp`.

- [ ] **Step 7: Run the verification script — expect PASS**

Run the same script from Step 1 unchanged.
Expected: all assertions pass, no output.

- [ ] **Step 8: Run the full test suite and the CLI help check**

Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && env -u LD_LIBRARY_PATH -u LD_PRELOAD .venv/bin/python -m pytest -q --deselect tests/test_deploy_units.py::test_systemd_units_parse'`
Expected: output ends with `passed`, contains no `failed` / `error`, and does not mention `test_stdio_still_lists_twelve_tools` (spec A3).

Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m videocraft_core.cli mcp --help'`
Expected: help text present, no `stdio`, no `--transport` (spec A2).

- [ ] **Step 9: Commit**

```bash
git -C /root/projects/videocraft add -A
git -C /root/projects/videocraft commit -m "refactor(mcp): remove stdio server and make mcp entry HTTP-only"
```

---

### Task 2: Remove harness registration shims

**Ticket:** 03 (`03-harness-shims-removal.md`) — Spec assertion A4.

**Files:**
- Delete: `/root/projects/videocraft/.mcp.json`
- Delete: `/root/projects/videocraft/opencode.json`
- Delete: `/root/projects/videocraft/mcp/codex-global-snippet.toml`
- Delete dir: `/root/projects/videocraft/.trae/`, `/root/projects/videocraft/.codebuddy/`, `/root/projects/videocraft/.claude/`
- Delete symlink: `/root/projects/videocraft/CLAUDE.md`
- Modify: `/root/projects/videocraft/AGENTS.md` (stdio command lines and harness registration table)

**Interfaces:**
- Consumes: Task 1's HTTP-only `mcp` subcommand.
- Produces: no local-command MCP registration anywhere in the server repo; root `skills/` untouched.

**ADR constraint:** 遵循 ADR-0005（移除多 harness 注册薄壳，不得替换方案）；保留 AGENTS.md 的通用 harness 定位（Q1 冻结决策）。

- [ ] **Step 1: Write the failing verification script (RED)**

Local temp script asserting `not path.exists()` for each of the seven paths in the Files list, and `(root/"skills").is_dir()`.
Run via stdin as in Task 1 Step 1.
Expected: FAIL — all seven paths still exist.

- [ ] **Step 2: Delete the registration files and directories**

Remove exactly the seven paths listed above. Do not touch `skills/`, `assets` symlink, or `.gitignore`.

- [ ] **Step 3: Clean the server AGENTS.md**

In `/root/projects/videocraft/AGENTS.md`: remove the `scripts/videocraft-mcp` shim line from the tree listing, the `scripts/videocraft mcp  # 以 stdio 启动…` CLI example, the `名字 videocraft，stdio local，命令：…` paragraph, and the "各 harness 注册薄壳" table. Keep the generic "任何 agent harness 开箱即读" positioning and the Streamable HTTP registration JSON example (lines ~124–136).

- [ ] **Step 4: Run the verification script — expect PASS**

Run the Step 1 script unchanged.
Expected: all assertions pass.

- [ ] **Step 5: Commit**

```bash
git -C /root/projects/videocraft add -A
git -C /root/projects/videocraft commit -m "chore: remove per-harness stdio registration shims"
```

---

### Task 3: Converge client contract and configs

**Ticket:** 04 (`04-contract-and-client-sync.md`) — Spec assertions A6, A7.

**Files:**
- Modify: `d:/yecll/Documents/LocalCode/VideoCraft/docs/agents/editing-mcp-capability-matrix.md`
- Modify: `d:/yecll/Documents/LocalCode/VideoCraft/plugin/videocraft/docs/editing-mcp-capability-matrix.md` (byte-identical copy)
- Modify: `d:/yecll/Documents/LocalCode/VideoCraft/AGENTS.md` (lines 15, 99–100, 118–121, and any stdio/harness-registration guidance)
- Modify: `C:/Users/yecll/.workbuddy/mcp.json` (user-level, outside git)

**Interfaces:**
- Consumes: Task 2's deletion of server registration shims.
- Produces: HTTP-only live documentation; `mcpServers` contains only `videocraft-remote`; `disabledMcpServers` is empty. `GLOSSARY.md` already updated in G1 — do not re-edit.

**ADR constraint:** 遵循 ADR-0005（远程 11 工具契约零改动、随包副本逐字同步，不得替换方案）。

- [ ] **Step 1: Write the failing verification script (RED)**

Local temp PowerShell script asserting:
- capability matrix source contains neither `Local stdio` nor `stdio`
- `git diff --no-index --quiet` between source and plugin copy succeeds (exit 0)
- client `AGENTS.md` contains no `videocraft-development` / `stdio 入口` lines
- parsed `$env:USERPROFILE\.workbuddy\mcp.json`: `$j.mcpServers.PSObject.Properties.Name -join ','` equals `videocraft-remote`, `$j.disabledMcpServers.Count -eq 0`, and no `videocraft-development` property

Expected: FAIL — current docs and config still carry the stale entries.

- [ ] **Step 2: Rewrite the capability matrix header and table**

In `docs/agents/editing-mcp-capability-matrix.md`: change the Scope paragraph to drop "parity between local stdio and remote HTTP tool counts" and the "registered development stdio tools" phrasing; rename the column `Local stdio / core capability` to `Core capability (local)`, replace cell values that say `(core / local stdio)` with `(core)`, and keep every Remote HTTP capability / Classification / Evidence cell **verbatim**. Keep the 11-tool inventory line unchanged.

- [ ] **Step 3: Sync the plugin copy byte-for-byte**

Copy the edited editor source over `plugin/videocraft/docs/editing-mcp-capability-matrix.md` verbatim (no separate edits).

- [ ] **Step 4: Clean client AGENTS.md**

In client `AGENTS.md`: delete the sentence about the disabled SSH stdio entry `videocraft-development` (line 15) and any stdio startup command / harness registration guidance; keep the HTTP connection facts and the three-environment responsibility split. Do not touch historical dated entries other than removing the stale stdio clause.

- [ ] **Step 5: Remove the user-level stdio registration**

In `C:/Users/yecll/.workbuddy/mcp.json`: remove the whole `videocraft-development` object from `mcpServers` and remove its name from `disabledMcpServers` (leaving `[]`). Validate the file parses as JSON afterwards.

- [ ] **Step 6: Run the verification script — expect PASS**

Run the Step 1 script unchanged.
Expected: all assertions pass (spec A6, A7).

- [ ] **Step 7: Commit the tracked files**

```bash
git -C d:/yecll/Documents/LocalCode/VideoCraft add docs/agents/editing-mcp-capability-matrix.md plugin/videocraft/docs/editing-mcp-capability-matrix.md AGENTS.md
git -C d:/yecll/Documents/LocalCode/VideoCraft commit -m "docs: converge capability matrix and client config to HTTP-only"
```
User-level `mcp.json` is outside git — no commit for it.

---

### Task 4: Rebuild, live-accept and close the ledger

**Ticket:** 05 (`05-live-acceptance-and-ledger.md`) — Spec assertions A8, A9, A10.

**Files:**
- Modify: `.scratch/videocraft-http-only/progress.md` (evidence summary + G5 row)

**Interfaces:**
- Consumes: Task 1's committed code, Task 3's converged client config.
- Produces: verified test environment on the new image tag; G5 evidence in the topic ledger.

**ADR constraint:** 遵循 ADR-0004（compose 四服务拓扑与镜像 tag = 完整 HEAD SHA 不变）、ADR-0001（Bearer 注入路径不变）；宿主级改动按 Global Constraints 先报告后执行。

**Host-level gate:** Steps 1–4 require reporting the plan and rollback path to the user and receiving explicit approval **before execution**. Rollback: keep the previous image tag; on failure `docker compose` back to the old tag and restore any changed orchestration template from `/root/deploy-backups/`.

- [ ] **Step 1: Build the new image from the clean checkout**

Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && bash deploy/build-image.sh'`
Expected: build succeeds; image tag equals the checkout's full 40-char HEAD SHA.

- [ ] **Step 2: Switch the test environment to the new tag**

Run the compose up using the existing `/etc/videocraft/compose.env`; verify all four services are up and the mcp container launches with the simplified command.
Expected: four containers `Up`; no `--transport` in the running command.

- [ ] **Step 3: Verify version consistency (A9)**

Run: `ssh ZZZ.Video 'git -C /opt/videocraft rev-parse HEAD'`
Expected: equals the running image tag and `videocraft_selfcheck`'s version field, character-for-character over the full 40-character SHA.

- [ ] **Step 4: Run live acceptance and tool inventory (A8)**

Run: `ssh ZZZ.Video 'cd /opt/videocraft && bash scripts/videocraft accept-remote --url http://192.168.88.4:8000/mcp --media nas://raw/完成/广汽丰田-汉兰达-测试1/话术/2.MP4 --output nas://output/test/accept-<timestamp>.mp4 --timeout 300 --out /tmp/accept-<timestamp>.json'`
Expected: 12/12 PASS, `fail=0`, `skip=0`; MCP `tools/list` returns exactly 11 tools with the names listed in the capability matrix.

- [ ] **Step 5: Write the G5 evidence summary back to the ledger**

Append to `.scratch/videocraft-http-only/progress.md` under `## Evidence`: commits per task, A1–A10 results, image tag / HEAD / selfcheck version triple, acceptance report path, and confirmation that no `.partial` artifacts remain (A10). Add the G5 gate row with the user's sign-off status.

- [ ] **Step 6: Await G5 sign-off**

Do not delete any workspace or merge branches until the user signs G5 per `finishing-a-development-branch`.
