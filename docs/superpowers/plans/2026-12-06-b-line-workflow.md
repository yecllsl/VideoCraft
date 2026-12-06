# B 线试点：失败重试 / 受控 requeue 与清理 / 磁盘配额 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 在不改 MCP 契约与既有 ADR 的前提下，给暂态失败加 worker 内自动 retry、给管理员 requeue 加三道 guard，并新增管理员清理 CLI 与产物配额软约束。

**Architecture:** 四个任务分两条独立链：spec 01 链为 Task 1（worker 内 retry + `attempts`）→ Task 2（既有 `job requeue` CLI 三 guard）；spec 02 链为 Task 3（管理员清理 CLI + 恢复）→ Task 4（产物配额统计与软告警）。链内顺序遵循 ticket blocking edges，跨链无依赖。所有实现落在服务端开发 checkout，客户端仓库只保存本 plan 与门禁结论。

**Tech Stack:** Python（服务端 dev checkout 的 `.venv`）、既有 pytest 测试套件、既有 `videocraft_core/jobs.py` / `videocraft_core/multiuser/admin_cli.py` / `mcp/videocraft_mcp/tools.py`、既有 `videocraft ops backup|restore`、服务端管理员 CLI。

**Spec:** `.scratch/videocraft-b-line-workflow/01-retry-requeue-spec.md`、`02-cleanup-quota-spec.md`；tickets `03-retry-worker-loop.md`、`04-requeue-guards.md`、`05-cleanup-cli.md`、`06-artifact-quota.md`；`progress.md`（G1 2026-12-06 签核通过）。

> 本 plan 是纯 spec → plan 转换：不进入 `brainstorming`，不质疑、不改写已冻结的 G1 决策，不新增 spec 外决策。输入仅两份 spec + `GLOSSARY.md` + ADR-0004 / ADR-0008。

## 术语速查块

- **重试（retry）**：同一任务因可重试失败在 worker 内再次执行，`job_id` 不变；只对白名单暂态失败自动触发。不是重排、不是重新提交。
- **重排（requeue）**：管理员把已失败任务复位后重新入队；本 spec 沿用既有 CLI 的 `new_job_id` 返回语义，只经服务端管理员 CLI，没有 MCP 工具和终端用户入口。
- **重新提交**：agent 经既有提交工具新建任务，产生新 `job_id`；不在本 plan 范围。
- **worker 池**：按 kind 分组的常驻 worker 容器组；retry 发生在 worker 内，不新建 job、不重新入队、不新增队列 / 调度器。
- **worker_id**：任务归属标识（节点 + 池）；心跳、锁文件、孤儿恢复以它为边界，本 plan 不改。
- **HTTP 入口**：MCP 工具面的唯一入口（Streamable HTTP + Bearer）；本 plan 保持 12 工具、签名、URI、错误码不变。
- **部署命名空间**：`[storage].namespace` 决定的部署期事实，一期固定 `test`；产物路径为 `output/test/<project>` / `projects/test/<project>`，客户端不可配置。
- **契约编辑源**：`docs/agents/editing-mcp-capability-matrix.md`，工具契约唯一可编辑正文；Task 1 只改它的 `get_job_status` 行。
- **公平队列**：现有 JobStore 上按 owner 轮转的规则，默认每用户 1 活跃 / 4 排队；requeue guard 显式检查它，但规则本身不变。
- **产物配额**：按用户汇总 + 全局封顶的 `projects` / `output` 字节占用上限；超限只告警 + 管理员 CLI 清理，不阻塞写入。与「配额徽标」（页头活跃任务 / 上限，来自 `/api/jobs` 的 `limits`）是两套口径。
- **项目归属**：`(namespace, project) -> owner_user_id`；`raw` 全员共享只读，`projects` / `output` 按项目私有；产物配额按 `owner_id` 汇总。
- **审片字幕修订**：审片页每次保存产出新字幕文件 `-revN`，不覆盖既有字幕；清理对象 C，30 天门槛从创建时间起算。
- **令牌驻留面**：令牌以字面值存在的载体集合；清理审计只写动作 / 对象 / 字节数 / 操作者，不写媒体内容、不写令牌。

## Global Constraints

- MCP 保持 12 个工具签名 / URI 形状 / 错误码集合全部不变；不新增第 13 个工具、不新增错误码（spec 01 / 02）。
- 不新增 ADR；ADR-0004 的 JobStore / worker 池边界、ADR-0008 决策 1 / 6 / 7 / 10 均不变。
- 不新增队列 / 调度器 / Web 管理台；管理入口只走服务端管理员 CLI。
- retry：白名单封闭、default deny（`TRANSCRIBE_FAILED`、`ASSEMBLE_FAILED`、`NAS_UNAVAILABLE`、`TOOL_TIMEOUT`、`INTERNAL_ERROR`）；`TRANSCRIBE_FAILED` 且 `error_detail` 含 `no audio track` 不重试；最多 2 次重试（共 3 次尝试）；固定 30 秒；同一 `job_id`；全程 `state=running` / `stage` 不变；只 `fail` / `timeout` 事件（stage `starting` / `rendering`）进入；`publish_failed` 与 `interrupted` 跳过。
- requeue：保留 `new_job_id`；只 `state=failed`；产物已存在则拒绝；按 `owner_id` 显式检查 `[queue]` 的 `max_active_jobs_per_user` / `max_queued_jobs_per_user`，超出返回 `LIMIT_EXCEEDED`；管理员不限。
- 清理：统一 30 天保留期，A 从 `finished_at`、B / C 从创建时间起算；只清理超门槛对象；只由管理员显式触发，不自动跑；A（jobs 历史含 `result`）/ B（项目产物）/ C（`-revN` 修订）纳入，D（`audit_events`）与 E（`raw`）永不清理；词级数据随 `job.result` 清理丢失，明确接受。
- 恢复只走既有 `videocraft ops backup|restore`；不新建 `.trash` / 回收站目录；窗口 = 30 天保留期。
- 产物配额：默认每用户 10 GiB、全局 100 GiB，可配置覆盖；`admin` 不限；不设项目级独立上限；超限只告警 + 要求管理员 CLI 清理，写入不阻塞、无新错误码；不改 `[queue]` 的 1 / 4 与 `LIMIT_EXCEEDED` 语义。
- 审计最小字段：动作 / 对象 / 字节数 / 操作者；不写媒体内容、不写令牌。
- `<worktree>` = 服务端开发 checkout；`<py>` = `env -u LD_LIBRARY_PATH -u LD_PRELOAD .venv/bin/python`。所有验收在 dev checkout 按 spec 原样执行；不插入真实 NAS 数据；本阶段不做 live 验收（延后到 G6）。
- 版本一致性断言不在本 plan：发布时按 ADR-0004 的 40 位 SHA exact 另验。

## Review Focus

以下为 spec 显式钉住、最易误伤的高风险输入；全部由 spec 既有 test seam 覆盖，本 plan 不新增测试设计：

- `TRANSCRIBE_FAILED` 且 `error_detail` 含 `no audio track`：应判输入类、`attempts == 1` → Task 1 的 `non_retryable`（spec seam 1）。
- `publish_failed` / `interrupted`：不得自动 retry → Task 1 的 `publish_failure_no_retry`（spec seam 1）。
- `succeeded` / `cancelled` / `interrupted` 被 requeue：必须拒绝且 `jobs` 表无新增行 → Task 2 的 `requeue_guards`（spec seam 3）。
- 产物已存在、或用户活跃 / 排队数超 `[queue]` 上限：requeue 必须拒绝并返回 `LIMIT_EXCEEDED` → Task 2 的 `requeue_guards`（spec seam 3）。
- `audit_events` / `raw` 被当清理候选：必须不出现在候选清单 → Task 3 的 `cleanup_retention_scope`（spec seam 1）。

## 验收标准 → Verification 映射

| 验收标准 | 覆盖任务 | Verification step |
|---|---|---|
| R1 白名单内自动 retry | Task 1 | Step 9 |
| R2 白名单外不 retry | Task 1 | Step 9 |
| R3 阶段过滤 | Task 1 | Step 9 |
| R4 字段与契约 | Task 1 | Step 9 |
| R5 requeue guard | Task 2 | Step 7 |
| R6 requeue 正常路径 | Task 2 | Step 7 |
| R7 全量回归 | Task 1 Step 9、Task 2 Step 7、Task 3 Step 8、Task 4 Step 7 | 四任务均验 |
| C1 清理范围与保留期 | Task 3 | Step 8 |
| C2 审计与恢复 | Task 3 | Step 8 |
| C3 配额口径 | Task 4 | Step 7 |
| C4 超限软约束 | Task 4 | Step 7 |
| C5 权限 | Task 3 | Step 8 |
| C6 契约不变 | Task 3 Step 8、Task 4 Step 7 | 两任务均验 |
| C7 全量回归 | Task 3 Step 8、Task 4 Step 7 | 两任务均验 |

---

### Task 1: Worker 内自动 retry 与 `attempts` 字段（ticket `03-retry-worker-loop.md`）

**Files:**
- Modify: `<worktree>/videocraft_core/jobs.py`（`attempts` 落库 / 终态写入口径；`STAGES` / `TERMINAL` / `LEGAL` 不变）
- Modify: `<worktree>/mcp/videocraft_mcp/tools.py`（`get_job_status` 纯加法返回 `attempts`；`tools/list` 与错误码集合不变）
- Modify: `<worktree>/docs/agents/editing-mcp-capability-matrix.md`（「工具契约速查」`get_job_status` 行）
- Test: `<worktree>/tests/test_worker_supervision.py`
- Test: `<worktree>/tests/test_remote_tools.py`

**Interfaces:**
- Consumes: spec 01 的封闭白名单、阶段过滤、次数 / 间隔；G1 签核事实。
- Produces: `job.attempts`（整数，`get_job_status` 的 job 对象纯加法字段）；`finish(failed)` 取最后一次失败值的终态语义（Task 2 依赖 `state=failed` 判据）；`LEGAL` 迁移表不变。

**ADR 约束（不得替换方案）：**
- 遵循 ADR-0004，不得替换方案：队列访问收敛在 JobStore 后、worker 按 kind 路由的池边界不变；retry 是 worker 内循环，不新建 job、不重新入队、不引入 Redis / 消息代理 / 独立调度器。
- 遵循 ADR-0008 决策 1 / 7，不得替换方案：MCP 12 工具签名 / URI / 错误码不变；`jobs.owner_id` 归属与公平队列（1 活跃 / 4 排队）不变，retry 不占新配额。

- [ ] **Step 1: RED — worker 单测（spec seam 1）**

  在 `tests/test_worker_supervision.py` 按 spec 既有切入点新增三个用例，沿用该文件既有假 store 与假时钟，断言逐字取自 spec 01 R1/R2/R3；不新增测试文件、不重新设计 seam：
  - `transient_retry`：白名单内失败 → `attempts == 3`、间隔序列 `[30, 30]`、任务最终 `state=failed`（三次均失败）或 `succeeded`、全程无新 job 行。
  - `non_retryable`：白名单外 → `attempts == 1`、`state=failed`；`TRANSCRIBE_FAILED` 且 `error_detail` 含 `no audio track` 同样 `attempts == 1`。
  - `publish_failure_no_retry`：`publish_failed`、`interrupted` 两种失败均 `attempts == 1`，无新 job 行。

- [ ] **Step 2: 确认 RED**

  Run:
  ```
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_worker_supervision.py -k transient_retry'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_worker_supervision.py -k non_retryable'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_worker_supervision.py -k publish_failure_no_retry'
  ```
  Expected: 三条均 FAIL（retry 循环与 `attempts` 尚未实现）。

- [ ] **Step 3: 实现 retry 循环（最小代码）**

  在与 `tests/test_worker_supervision.py` 对应的既有 worker 监督实现模块内（由该测试文件 import 定位，不新建模块）实现：封闭白名单判断、`no audio track` 输入类排除、`fail` / `timeout` 且 stage `starting` / `rendering` 过滤、`attempts` 初始 1 每次 +1 上限 3、两次间隔固定 30 秒、期间 `state=running` / `stage` 不变、用尽后 `finish(failed)` 取最后一次失败值；在 `videocraft_core/jobs.py` 落 `attempts`。不改 `LEGAL`、不新建 job、不重新入队、不占新配额。

- [ ] **Step 4: 确认 worker RED 转 GREEN**

  Run: 同 Step 2 三条命令。
  Expected: R1 / R2 / R3 各 `1 passed`。

- [ ] **Step 5: RED — MCP 工具面（spec seam 2）**

  在 `tests/test_remote_tools.py` 扩展 `attempts_field` 用例，断言 `get_job_status` 的 job 对象含整数 `attempts`、`tools/list` 返回 12 个工具、错误码集合与能力矩阵一致。不新增测试文件。

- [ ] **Step 6: 确认 RED**

  Run: `ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_remote_tools.py -k attempts_field'`
  Expected: FAIL（`attempts` 未返回）。

- [ ] **Step 7: 实现字段与契约同步**

  在 `mcp/videocraft_mcp/tools.py` 的 `get_job_status` job 对象纯加法返回 `attempts`；在 `docs/agents/editing-mcp-capability-matrix.md`「工具契约速查」`get_job_status` 行补 `attempts` 说明。不改工具签名 / URI / 错误码。

- [ ] **Step 8: 确认 GREEN**

  Run: `ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_remote_tools.py -k attempts_field'`
  Expected: R4 `1 passed`。

- [ ] **Step 9: Verification — R1 / R2 / R3 / R4 / R7（本票部分）**

  Run（按 spec 原样，`<worktree>` 与 `<py>` 见 Global Constraints）：
  ```
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_worker_supervision.py -k transient_retry'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_worker_supervision.py -k non_retryable'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_worker_supervision.py -k publish_failure_no_retry'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_remote_tools.py -k attempts_field'
  grep -c "attempts" docs/agents/editing-mcp-capability-matrix.md
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q'
  ```
  Expected: 前四条各 `1 passed`；`grep -c` 输出 ≥1；`tools/list` 返回 12 工具且错误码集合与能力矩阵一致；全量 pytest `0 failed`、`0 error`。

- [ ] **Step 10: Commit**

  ```bash
  git add tests/test_worker_supervision.py tests/test_remote_tools.py videocraft_core/jobs.py mcp/videocraft_mcp/tools.py docs/agents/editing-mcp-capability-matrix.md
  git commit -m "feat: worker transient retry with additive attempts field"
  ```

---

### Task 2: `job requeue` 三 guard（ticket `04-requeue-guards.md`）

**Files:**
- Modify: `<worktree>/videocraft_core/multiuser/admin_cli.py`（既有 `job requeue`，约 169–187 行）
- Test: `<worktree>/tests/test_multiuser_cli.py`

**Interfaces:**
- Consumes: Task 1 产出的 `videocraft_core/jobs.py` 状态语义（`state=failed`、`TERMINAL`、`LEGAL` 不变）；spec 01 三 guard 与 `new_job_id` 返回契约。
- Produces: requeue 返回 JSON（`job_id` / `new_job_id` / `kind` / `state=queued`）；`job.requeue` 审计行 metadata 含 `new_job_id`。

**ADR 约束（不得替换方案）：**
- 遵循 ADR-0004，不得替换方案：JobStore 接口后的队列访问边界不变；不新增队列 / 调度器或跨池改派。
- 遵循 ADR-0008 决策 7 / 10，不得替换方案：公平队列上限与 `LIMIT_EXCEEDED` 语义不变，按 `owner_id` 检查、管理员不限；管理入口只走 CLI，不新增 Web 管理台。
- 遵循 ADR-0008 决策 1，不得替换方案：MCP 12 工具 / URI / 错误码集合不变，guard 只在既有 CLI 上加。

- [ ] **Step 1: RED — admin CLI（spec seam 3）**

  在 `tests/test_multiuser_cli.py` 按 spec 既有切入点扩展两组用例，断言逐字取自 spec 01 R5/R6；不新增测试文件：
  - `requeue_guards`：非 `failed` 终态（`succeeded` / `cancelled` / `interrupted`）、产物已存在、超 `[queue]` 上限三种情形各返回错误且 `jobs` 表无新增行。
  - `requeue_ok`：返回 JSON 含 `new_job_id != job_id`、`state=queued`；控制库审计 `job.requeue` 一行且 metadata 含 `new_job_id`；该用户活跃 / 排队计数 +1。

- [ ] **Step 2: 确认 RED**

  Run:
  ```
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_cli.py -k requeue_guards'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_cli.py -k requeue_ok'
  ```
  Expected: 两条均 FAIL（guard 尚未实现）。

- [ ] **Step 3: 实现三 guard（最小代码）**

  在既有 `job requeue` 子命令内依次加：① `state` 必须为 `failed`（`TERMINAL` 其余终态拒绝）；② 产物已存在则拒绝、不覆盖；③ 按 `owner_id` 用既有 `[queue]` 上限读取与 `LIMIT_EXCEEDED` 返回语义检查活跃 / 排队数，管理员不限。保留既有返回 JSON 与 `job.requeue` 审计（`new_job_id`）；不新增错误码 / MCP 工具，不改 CLI 其他子命令。

- [ ] **Step 4: 确认 RED 转 GREEN**

  Run: 同 Step 2 两条命令。
  Expected: R5 / R6 各 `1 passed`。

- [ ] **Step 5: 对照 spec 保留既有行为**

  核对 `admin_cli.py` 中 `new_job_id` 生成、`TERMINAL` 集合与审计写入未被三 guard 改写；除 guard 外无行为差异。

- [ ] **Step 6: 回归检查**

  Run: `ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q'`
  Expected: `0 failed`、`0 error`。

- [ ] **Step 7: Verification — R5 / R6 / R7（本票部分）**

  Run（按 spec 原样）：
  ```
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_cli.py -k requeue_guards'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_cli.py -k requeue_ok'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q'
  ```
  Expected: 前两条各 `1 passed`；三种 guard 情形 `jobs` 表均无新增行；正常路径 JSON 含 `new_job_id != job_id` / `state=queued`、审计 `job.requeue` 一行且 metadata 含 `new_job_id`、计数 +1；全量 pytest `0 failed`、`0 error`。

- [ ] **Step 8: Commit**

  ```bash
  git add tests/test_multiuser_cli.py videocraft_core/multiuser/admin_cli.py
  git commit -m "feat: guard admin requeue by terminal state, artifacts and queue limits"
  ```

---

### Task 3: 管理员清理 CLI 与恢复（ticket `05-cleanup-cli.md`）

**Files:**
- Modify: `<worktree>/videocraft_core/multiuser/admin_cli.py`（新增清理子命令，沿用 `user` / `project` / `ops` 的 CLI 形态）
- Modify: 既有 `ops backup` / `ops restore` 实现模块（由 CLI 注册定位，不新建回收站目录）
- Test: `<worktree>/tests/test_multiuser_ops.py`
- Test: `<worktree>/tests/test_multiuser_control.py`
- Test: `<worktree>/tests/test_remote_tools.py`

**Interfaces:**
- Consumes: Task 1 / 2 未改动的 `jobs` 表与 `audit_events` 结构；既有 `videocraft ops backup|restore` 能力；ADR-0008 决策 6 的项目归属表。
- Produces: 清理候选清单口径（A / B / C 纳入，D / E 排除）与字节统计口径，供 Task 4 复用；审计最小字段（动作 / 对象 / 字节数 / 操作者）。

**ADR 约束（不得替换方案）：**
- 遵循 ADR-0004，不得替换方案：`raw` 只读、`projects` / `output` 可写的 NAS 写边界不变；`raw` 永不清理。
- 遵循 ADR-0008 决策 6 / 10，不得替换方案：`(namespace, project) -> owner_user_id` 归属口径不变；管理一期只走 CLI / 配置文件，不新增网页管理台。
- 遵循 ADR-0008 决策 1，不得替换方案：MCP 12 工具签名 / URI / 错误码集合不变。
- 遵循 `GLOSSARY.md`「令牌驻留面」：审计不写媒体内容、不写令牌。

- [ ] **Step 1: RED — CLI 单测（spec seam 1）**

  在 `tests/test_multiuser_ops.py` 按 spec 既有切入点扩展 `cleanup_retention_scope` 与 `cleanup_audit_restore`，断言逐字取自 spec 02 C1/C2；不新增测试文件：
  - `cleanup_retention_scope`：30 天内对象不动；超 30 天的 A（jobs 历史含 `result`）、B（项目产物）、C（`-revN` 修订）进入候选；`audit_events` 与 `raw` 不在候选清单。
  - `cleanup_audit_restore`：审计行只含动作 / 对象 / 字节数 / 操作者；`ops restore` 在窗口内恢复被清理对象、窗口外不恢复。

- [ ] **Step 2: 确认 RED**

  Run:
  ```
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_ops.py -k cleanup_retention_scope'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_ops.py -k cleanup_audit_restore'
  ```
  Expected: 两条均 FAIL（清理子命令尚未实现）。

- [ ] **Step 3: 实现清理 CLI 与恢复路径（最小代码）**

  在既有管理员 CLI 加清理子命令：A 从 `finished_at`、B / C 从创建时间起算 30 天，只列超门槛候选；只由管理员显式触发、不自动跑；清理前走既有 `ops backup` 归档，恢复走既有 `ops restore`，不新建 `.trash` / 回收站；审计只写动作 / 对象 / 字节数 / 操作者。D / E 永不纳入。词级数据随 `job.result` 清理丢失，按 spec 明确接受，不额外承诺恢复。

- [ ] **Step 4: 确认 RED 转 GREEN**

  Run: 同 Step 2 两条命令。
  Expected: C1 / C2 各 `1 passed`。

- [ ] **Step 5: RED — 权限（spec seam 3）**

  在 `tests/test_multiuser_control.py` 扩展 `cleanup_admin_only`，断言普通用户 CLI 与 HTTP 均无清理入口；在 `tests/test_remote_tools.py` 扩展 `tools_inventory`，断言 `tools/list` 仍 12 工具、签名 / URI / 错误码与能力矩阵一致。不新增测试文件。

- [ ] **Step 6: 确认 RED 转 GREEN**

  Run:
  ```
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_control.py -k cleanup_admin_only'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_remote_tools.py -k tools_inventory'
  ```
  Expected: C5、C6（本票部分）各 `1 passed`。

- [ ] **Step 7: 回归检查**

  Run: `ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q'`
  Expected: `0 failed`、`0 error`。

- [ ] **Step 8: Verification — C1 / C2 / C5 / C6（本票部分）/ C7（本票部分）**

  Run（按 spec 原样）：
  ```
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_ops.py -k cleanup_retention_scope'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_ops.py -k cleanup_audit_restore'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_control.py -k cleanup_admin_only'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_remote_tools.py -k tools_inventory'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q'
  ```
  Expected: 前四条各 `1 passed`；全量 pytest `0 failed`、`0 error`。

- [ ] **Step 9: Commit**

  ```bash
  git add tests/test_multiuser_ops.py tests/test_multiuser_control.py tests/test_remote_tools.py videocraft_core/multiuser/admin_cli.py
  git commit -m "feat: admin cleanup CLI with 30-day retention and restore"
  ```

---

### Task 4: 产物配额软约束（ticket `06-artifact-quota.md`）

**Files:**
- Modify: `<worktree>/videocraft_core/multiuser/admin_cli.py`（复用 Task 3 的字节扫描口径输出配额统计；沿用既有配置加载路径扩展产物配额默认值）
- Test: `<worktree>/tests/test_multiuser_ops.py`
- Test: `<worktree>/tests/test_remote_tools.py`

**Interfaces:**
- Consumes: Task 3 产出的字节扫描口径（A / B / C 范围、D / E 排除）；既有 `[queue]` 配置读取（`max_active_jobs_per_user=1` / `max_queued_jobs_per_user=4`，不改）。
- Produces: 按 `owner_id` 的产物配额汇总 + 全局封顶统计；超限告警（不阻塞写入、无新错误码）。

**ADR 约束（不得替换方案）：**
- 遵循 ADR-0004，不得替换方案：`raw` 只读、`projects` / `output` 可写边界不变；不新建回收站目录。
- 遵循 ADR-0008 决策 6 / 7 / 10，不得替换方案：项目归属与任务配额（1 活跃 / 4 排队）口径不变；管理只走 CLI，不新增 Web 用量面板。
- 遵循 ADR-0008 决策 1，不得替换方案：MCP 12 工具签名 / URI / 错误码集合不变。
- 遵循 `GLOSSARY.md`「产物配额」与「配额徽标」两条术语的 `_Avoid_` 行：两套口径不得混用；本票只核对条目已写入，不重复登记术语。

- [ ] **Step 1: RED — 配额统计（spec seam 2）**

  在 `tests/test_multiuser_ops.py` 按 spec 既有切入点扩展 `artifact_quota_scope` 与 `soft_limit`，断言逐字取自 spec 02 C3/C4；不新增测试文件：
  - `artifact_quota_scope`：按 `owner_id` 汇总其拥有项目的 `projects` + `output` 字节数、全局为所有用户之和、`admin` 不限、无项目级独立上限；默认读配置为 10 / 100 GiB。
  - `soft_limit`：超限时写入仍成功、只产生告警，错误码集合与能力矩阵一致（无新增码）。

- [ ] **Step 2: 确认 RED**

  Run:
  ```
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_ops.py -k artifact_quota_scope'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_ops.py -k soft_limit'
  ```
  Expected: 两条均 FAIL（产物配额统计尚未实现）。

- [ ] **Step 3: 实现产物配额统计与软告警（最小代码）**

  复用 Task 3 的字节扫描口径，按 `owner_id` 汇总 `projects` + `output`、全局求和、`admin` 不限、不设项目级上限；配置项默认 10 GiB / 100 GiB 可覆盖；超限只告警并要求管理员 CLI 清理，写入路径不返回新错误码。不改 `[queue]` 上限与 `LIMIT_EXCEEDED` 语义。

- [ ] **Step 4: 确认 RED 转 GREEN**

  Run: 同 Step 2 两条命令。
  Expected: C3 / C4 各 `1 passed`。

- [ ] **Step 5: RED — 契约不变与术语核对**

  在 `tests/test_remote_tools.py` 扩展 `tools_inventory`（与 Task 3 同一用例的覆盖点），断言 `tools/list` 12 工具、签名 / URI / 错误码与能力矩阵一致；核对 `GLOSSARY.md`「产物配额」条目存在且与「配额徽标」区分。不新增测试文件。

- [ ] **Step 6: 确认 GREEN**

  Run:
  ```
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_remote_tools.py -k tools_inventory'
  grep -c "产物配额" GLOSSARY.md
  ```
  Expected: C6（本票部分）`1 passed`；`grep -c` 输出 ≥1。

- [ ] **Step 7: Verification — C3 / C4 / C6（本票部分）/ C7（本票部分）**

  Run（按 spec 原样）：
  ```
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_ops.py -k artifact_quota_scope'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_multiuser_ops.py -k soft_limit'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q tests/test_remote_tools.py -k tools_inventory'
  ssh ZZZ.Video 'cd <worktree> && <py> -m pytest -q'
  ```
  Expected: 前三条各 `1 passed`；全量 pytest `0 failed`、`0 error`；超限写入成功且无新增错误码。

- [ ] **Step 8: Commit**

  ```bash
  git add tests/test_multiuser_ops.py tests/test_remote_tools.py videocraft_core/multiuser/admin_cli.py
  git commit -m "feat: per-user artifact quota with soft warning and global cap"
  ```
