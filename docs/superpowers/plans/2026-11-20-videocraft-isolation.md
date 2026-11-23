# VideoCraft MCP 隔离与 GPU worker 池化 Implementation Plan（G1 重走版）

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把 MCP 控制面与任务执行面拆进容器（docker + nvidia-container-toolkit），队列多 worker 化（encode ×2 / asr ×1），`strict_subtitles` 迁出 MCP 进程，asr 池常驻模型；selfcheck 口径按部署形态切换，隔离边界不降级。

**Architecture:** 单镜像多入口（compose 指定 command），JobStore 扩 worker_id 归属 + kind 列表领取（asr 池内 strict 优先），心跳/锁/孤儿恢复按 worker_id 划界并上报 `model_ready`；selfcheck 在容器化模式下由 asr 池状态推导 `core_ok` / `asr.status`，兼容模式保持现状。宿主 systemd 托管持久 NAS 挂载，compose 栈由 systemd 单元 `RequiresMountsFor` 守护。不引入 Redis / 消息代理 / 独立调度器。

**Tech Stack:** Python 3.11（venv，faster-whisper 1.2.1 / ctranslate2 4.8.4）、SQLite JobStore、systemd、Docker + docker compose v2 + nvidia-container-toolkit。

**Spec:** `.scratch/videocraft-isolation/01-mcp-isolation-gpu-worker-pool-spec.md`（G1 重走版：用户 2026-11-20 冻结决策 B「保持隔离、改 selfcheck 口径」；`review-02.md` B3 处置。**执行前须确认 G1 人签核已通过**，见 `.scratch/videocraft-isolation/progress.md` 门禁行）

## Context（引自 spec，原样保留）

**Problem Statement：**

> MCP 服务端把客户端触达面与任务执行面混在同一个环境里：MCP 与单实例 Worker 都以 `videocraft` 用户裸跑在宿主上，无任何沙箱指令，NAS 三根全量挂给同一环境；客户端提交的任务（将来甚至提交的代码）没有隔离执行面。同时单实例 Worker 串行领取任务，一块 RTX 3060（NVENC/NVDEC 固定功能硬件 + 12GB 显存）的并行能力被软件层浪费；`strict_subtitles` 的 ASR 更是直接跑在 MCP 进程内。远期还有两台带 2060 / 3060 的 Linux 要作为 worker 节点加入调度。

**Solution：**

> 容器化执行层：docker + nvidia-container-toolkit，MCP 与按能力划分的 worker 池（encode ×2、asr ×1）均为容器，compose 管理。队列多 worker 化：按 kind 列表领取、jobs 行记录 worker_id 归属、恢复按归属清理。`strict_subtitles` 迁出 MCP 进程为 asr 池队列任务（同步等待契约不变），asr 池常驻 faster-whisper 模型消除冷启动。多机接缝留在 JobStore 接口与静态 Bearer 的 worker HTTP ingress（远期）。

（User Stories 1–11 与 Implementation Decisions 全文见 spec；决策值逐条钉入 Global Constraints 与各任务，未重新措辞。）

## 术语速查（引自 `GLOSSARY.md`「任务执行与隔离」节，执行 agent 零领域背景）

- **worker 池**：按 kind 分组的常驻 worker 容器组（encode 池领 `assemble` / `burn_subtitles`，asr 池领 `transcribe_candidate` / `strict_subtitles`）；既是任务的执行隔离边界，也是并发单元，池大小配置化。
- **worker_id**：任务归属标识，领取时写入 jobs 行，= 节点 + 池；心跳、锁文件、孤儿恢复都以它为边界，跨池 / 跨容器 / 跨节点不误判。
- **worker ingress**（远期，未建）：MCP 宿主为远端 worker 节点暴露的带认证内部 HTTP 队列入口（ADR-0004 留缝）；队列访问始终收敛在 JobStore 接口后。

## Global Constraints（每个任务隐含继承）

- 遵循 **ADR-0004**（`docs/adr/0004-containerized-worker-pool-isolation.md`），**不得替换方案**（B: systemd 原生加固、C: 微 VM、rootless podman 均已否决）；**ADR-0001** 认证语义不变（静态 Bearer，`remote.env` EnvironmentFile 形态）；ADR-0002 部署形态结论已被取代。
- **决策 B 冻结约束**：A7 原样——MCP 容器无 GPU 设备（`ls /dev/nvidia*` 无匹配）、不给 mcp 挂 `.runtime/models`；ADR-0004「MCP 容器无 GPU」不变。禁止以「诊断能力」为名注入 NVIDIA utility 或 gpu/video devices。
- 工具签名、超时、错误码、字段名与类型、`asr.status` 枚举、成功响应结构全部不变；唯一显式例外：selfcheck 纯加法 `pools` / `all_ok` / `deployment`，以及 `core_ok` / `asr.status` 推导来源按部署形态切换（容器化 = asr 池状态，兼容模式 = 现状）。兼容模式行为完全不变。
- `strict_subtitles`：MCP 工具提交后同步等待，180s 到点返回 `TOOL_TIMEOUT` 后任务继续执行并照常发布；错误详情增量附 job_id（仅错误路径加法）。
- 容器边界：所有容器 `999:996`；rootfs 只读 + tmpfs 工作区；mcp 只发布 8000 端口（绑 `192.168.88.4`，`allowed_hosts` 已校准）；worker 无对外端口；Bearer 经宿主 EnvironmentFile 注入，不进镜像 / compose 明文。
- NAS 按池最小挂载：mcp = raw ro + projects rw + output rw；encode = raw ro + output rw；asr = raw ro + projects rw。`var/remote/`（jobs DB / security_log / worker 锁 / job scratch）宿主本地盘整目录 bind 进全部容器；模型 `.runtime/models/` 只 bind 进 asr 容器。
- 镜像 tag = 完整 40 位 commit SHA（exact 比对）。镜像内容对齐宿主粘合层：系统 ffmpeg/NVENC、CUDA wheel、`RTLD_GLOBAL` 预加载、CJK 字体、`/data/media`、`assets` 链接。
- 单测命令（A2 口径，全量绿）：`pytest -q --deselect tests/test_deploy_units.py::test_systemd_units_parse`。
- 冻结基线（勿重新实测）：汉兰达素材 `话术/2.MP4` 84.821s / 37 段 / CUDA `seconds` 7.5s；驱动 620.70.06；UID/GID 999/996；jobs DB 在宿主本地盘。
- 环境边界：代码实现与单测全部在服务端开发 checkout `/root/projects/videocraft/`（经 `ssh ZZZ.Video`，远程命令约定见根 `AGENTS.md`）；测试环境 `/opt/videocraft/` 只在 Task 10/11 触碰；NAS 只在验收步骤写产物。
- 素材完整 URI：`nas://raw/完成/广汽丰田-汉兰达-测试1/话术/2.MP4`（2026-11-20 只读核实，601621601 B）。

## Review Focus

1. **旧库迁移**：既有 `var/remote/jobs.db`（无 `worker_id` 列、`worker_state` 单行表）首次被新代码打开必须无损迁移 → 测试钉在 Task 1 / Task 2。
2. **兼容窗口期与 selfcheck 双口径**：代码已升级、容器未切换时，单 worker（`worker_id="host-1"`、无 `pools` toml 键）领取 / 心跳 / 恢复 / `core_ok` / `asr.status` 必须与现状完全一致 → 钉在 Task 3 / Task 4。
3. **strict 等待期终态竞态**：任务在 180s 内到达 cancelled / failed / 发布冲突时，同步等待必须以既有错误码返回而非挂死 → 钉在 Task 5。
4. **双 worker 同时启动竞争**：per-worker 锁不同名；security log 轮转并发不得致命 → 钉在 Task 3。
5. **容器化 selfcheck 口径与只读 rootfs 粘合**：`asr.status` 误红 / 误绿（模型未就绪却 configured 或已就绪却 unavailable）、目录预创建 / 模型目录 / NVENC / CJK 字体在容器内真实可用 → 钉在 Task 4（`model_ready` 与双口径单测）和 Task 8（dev 栈全链路冒烟）。

## Ticket → Task 映射（遵循 blocking edges：02 无前置；03/04/05 依赖 02；06 依赖 02/03/04；07 依赖 06 且建议 05 先行）

| Ticket | Task |
|---|---|
| 02 队列多 worker 化 | 1, 2, 3, 4 |
| 03 strict 队列化与常驻 ASR | 5, 6 |
| 04 镜像与 compose 栈 | 7, 8 |
| 05 契约与文档同步 | 9 |
| 06 测试环境切换与回滚演练 | 10 |
| 07 live 验收与台账回写 | 11 |

## 断言覆盖表（A1–A12 一条不落）

| 断言 | 覆盖任务（验证步骤所在） |
|---|---|
| A1 live 回归基线 | Task 10（切换后完整调用复跑）、Task 11 |
| A2 单测面全绿 | Task 1–6 每任务 Verification；新增用例：并发 claim 互斥（T1）、kind 路由（T1）、strict 优先（T1）、recover 归属清理（T2）、selfcheck pools + `model_ready` + 双口径（T4） |
| A3 并行实证 | Task 11 |
| A4 strict 契约不变 | Task 5（dev 冒烟）、Task 11（live） |
| A5 常驻模型 | Task 6（dev 冒烟）、Task 11 |
| A6 优先级实证 | Task 1（单测）、Task 11（live；按 spec 场景验收，1s 轮询下未必触发优先级路径，逻辑由 T1 覆盖） |
| A7 隔离实证 | Task 8、Task 11（mcp 无 `/dev/nvidia*` 原样断言） |
| A8 selfcheck 池口径 | Task 4（结构 + 双口径）、Task 11（live） |
| A9 故障域实证 | Task 11 |
| A10 版本一致性 | Task 7（tag）、Task 10、Task 11 |
| A11 回滚演练 | Task 10 |
| A12 台账回写 | Task 11 |

---

### Task 1: JobStore worker_id 归属与 kind 列表领取（ticket 02）

**遵循 ADR-0004，不得替换方案。**

**Files:**
- Modify: `videocraft_core/jobs.py`
- Modify: `videocraft_core/worker.py`（仅 claim 调用点最小适配）
- Test: `tests/test_jobs_state.py`（既有 seam 扩展）
- Modify（旧签名调用点，实测清单）: `tests/test_worker_publish.py`（11 处）、`tests/test_worker_supervision.py`（5 处）、`tests/test_worker_asr.py`（2 处）、`tests/test_remote_tools.py`（2 处）、`tests/test_jobs_state.py`（21 处）

**Interfaces:**
- Produces:
  - `Job.worker_id: str | None`（dataclass 字段，`_row_to_job` 读取）
  - `JobStore.claim_next(self, *, kinds: list[str], worker_id: str, now_ms: int | None = None, timeout_ms: int) -> Job | None`（旧 `kind: str` 删除，全仓调用方 Step 1 收口）
  - `JobStore.create_strict(self, request: dict[str, Any], *, now_ms: int | None = None) -> str`（与兄弟方法一致返回 `job_id`；单输出 URI 冲突守卫照 `_create_output_job`（`jobs.py:180`）同事务范式，不用两步法 `find_active_by_output`）
  - 临时兼容：`Worker.__init__` 加 `worker_id: str = "host-1"`（Task 3 扩展）

- [ ] **Step 1: 全仓调用面收口 + 失败测试**（新用例追加到 `tests/test_jobs_state.py`）
  - `grep -rn "claim_next(" --include="*.py" .` 全仓列出旧签名调用点，逐个改 `kinds=[...]` + `worker_id=...`（任一遗漏会让后续每任务全量门禁永久红）；旧 `kind="assemble"` 用 `kinds=["assemble"]` 等价表达。
  - `test_reopen_migrates_worker_id_column`：旧 schema DB 插入 running 行，重开后 `worker_id` 可读且旧行保留。
  - `test_claim_kinds_list_routes_and_sets_worker_id`：领取返回行 `worker_id == "w1"` 且只领列表内 kind 的最早者。
  - `test_claim_priority_strict_before_batch`：先入队 transcribe、后入队 strict → 领 strict（A6 单测层）。
  - `test_concurrent_claims_are_mutually_exclusive`：两 `JobStore` + `ThreadPoolExecutor` 争同一行，仅一方拿到。
  - `test_create_strict_queued_and_output_conflict`：kind 正确；同输出 URI 的 active 任务触发既有冲突错误码。

- [ ] **Step 2: 跑测试确认失败**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q tests/test_jobs_state.py'`
  Expected: FAIL（`claim_next` 不接受新参数 / `worker_id` 不存在）

- [ ] **Step 3: 实现 `jobs.py`**
  - 迁移：`PRAGMA table_info(jobs)` 无 `worker_id` → `ALTER TABLE jobs ADD COLUMN worker_id TEXT`；`UPDATE jobs SET worker_id='host-1' WHERE worker_id IS NULL AND state IN ('running','cancelling')`（兼容窗口期旧行归属宿主单 worker）。
  - `claim_next`：`WHERE state='queued' AND kind IN (…)` `ORDER BY CASE kind WHEN 'strict_subtitles' THEN 0 ELSE 1 END, created_at, id LIMIT 1`，条件 UPDATE 增加 `worker_id=?`；既有短事务 / FIFO / kind 过滤不变。跨 kind 顺序改为列表内 FIFO（spec「按 kind 列表领取」语义）。
  - `create_strict` 按 `_create_output_job` 范式实现。
  - `worker.py` 三连 claim 改单次 `claim_next(kinds=["assemble", "burn_subtitles", "transcribe_candidate"], worker_id="host-1", ...)`。

- [ ] **Step 4: 通过 + 全量**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q --deselect tests/test_deploy_units.py::test_systemd_units_parse'`
  Expected: 全量绿

- [ ] **Step 5: Commit**
  ```bash
  git add videocraft_core/jobs.py videocraft_core/worker.py tests/test_jobs_state.py tests/test_worker_publish.py tests/test_worker_supervision.py tests/test_worker_asr.py tests/test_remote_tools.py
  git commit -m "feat(jobs): worker_id 归属列与 kind 列表领取（strict 优先）"
  ```

---

### Task 2: per-worker 心跳（含 `model_ready`）与归属恢复（ticket 02）

**遵循 ADR-0004，不得替换方案。**

**Files:**
- Modify: `videocraft_core/jobs.py`
- Modify: `videocraft_core/worker.py`（heartbeat / recover 调用点）
- Modify: `videocraft_core/cli.py`（`_cmd_remote_worker` Publisher 心跳 lambda，`cli.py:43-48`）
- Test: `tests/test_jobs_heartbeat.py`、`tests/test_cli_remote.py`、`tests/test_worker_supervision.py`

**Interfaces:**
- Produces:
  - `worker_state` 新 schema：`worker_id TEXT PRIMARY KEY, pool TEXT NOT NULL, pid INT, started_at INT, heartbeat_at INT, current_job_id TEXT, lock_path TEXT, model_ready INT NOT NULL DEFAULT 0`（旧单行表无 `worker_id` → DROP 重建，心跳为瞬态数据）
  - `JobStore.heartbeat(self, *, worker_id: str, pool: str, pid: int, current_job_id: str | None, lock_path: str | None = None, model_ready: bool = False, now_ms: int | None = None) -> None`（UPSERT by worker_id）
  - `JobStore.worker_rows(self, *, stale_ms: int, now_ms: int | None = None) -> list[dict[str, Any]]`（每行含 `worker_id, pool, pid, started_at, heartbeat_at, current_job_id, model_ready: bool, alive: bool`）
  - 旧 `worker_status(*, stale_ms, now_ms=None)` **保留为 3 行薄包装**（从 `worker_rows` 最新存活行构造旧字段），Task 4 再删——让 `tools.py` property 与两个测试文件在 Task 2 提交点仍可运行
  - `JobStore.recover(self, *, worker_id: str, now_ms: int | None = None) -> list[Job]`（只迁移 `worker_id=?` 的 running/cancelling 行）
  - ponytail：`worker_id` 永久下线时其 running 任务无人 recover、输出预留被 `OUTPUT_CONFLICT` 占住；升级路径：启动时对 stale worker 行二次 recover，或 selfcheck `pools` 暴露僵死任务计数。

- [ ] **Step 1: 失败测试**
  - `test_heartbeat_per_worker_upsert_and_rows`：两个 worker_id 各自心跳，`worker_rows` 返回两行，`alive` 按 `stale_ms` 判定。
  - `test_model_ready_heartbeat_roundtrip`：`model_ready=True` 心跳后 `worker_rows` 对应行为 True；再次心跳默认 `False` 覆盖为 False（决策 B 的池状态来源）。
  - `test_worker_rows_stale_flips_alive`：推进 now，`alive` 翻转。
  - `test_recover_only_own_rows`：w1/w2 各一行 running，`recover(worker_id="w1")` 只动 w1（A2 归属清理）。
  - `test_worker_state_legacy_table_recreated`：旧单行表重开后新 schema 可插入。
  - 更新本文件、`test_cli_remote.py`、`test_worker_supervision.py` 中直接调 `store.heartbeat(...)` 的旧签名（旧 `worker_status` 调用因薄包装保留不必动）。

- [ ] **Step 2: 跑测试确认失败**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q tests/test_jobs_heartbeat.py tests/test_cli_remote.py tests/test_worker_supervision.py'`
  Expected: FAIL

- [ ] **Step 3: 实现**
  - `jobs.py`：schema / 迁移 / 方法如 Interfaces（含薄包装）；`recover` SQL 只加 `AND worker_id=?`。
  - `worker.py`：`run_forever` 心跳传 `worker_id=self.worker_id, pool="host"`（pool 属性 Task 3 引入，此处先字面量；asr 池的 `model_ready` 由 Task 6 传）；`Worker.recover()` 调 `store.recover(worker_id=self.worker_id, ...)`。
  - `cli.py`：Publisher 心跳 lambda 传 `worker_id=w.worker_id, pool="host"`（`test_cli_remote.py` 的 `pub._heartbeat("j1")` 钉此路径）。

- [ ] **Step 4: 通过 + 全量**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q --deselect tests/test_deploy_units.py::test_systemd_units_parse'`
  Expected: 全量绿（含 `test_cli_remote.py`，B1 永久红风险消除）

- [ ] **Step 5: Commit**
  ```bash
  git add videocraft_core/jobs.py videocraft_core/worker.py videocraft_core/cli.py tests/test_jobs_heartbeat.py tests/test_cli_remote.py tests/test_worker_supervision.py
  git commit -m "feat(jobs): worker_state per-worker 化、model_ready 心跳与归属恢复"
  ```

---

### Task 3: Worker 多实例化与 CLI 参数（ticket 02）

**遵循 ADR-0004，不得替换方案。** 单 worker 配置下行为与现状完全兼容。

**Files:**
- Modify: `videocraft_core/worker.py`、`videocraft_core/cli.py`
- Test: `tests/test_worker_supervision.py`

**Interfaces:**
- Produces:
  - `Worker.__init__(self, jobs: JobsConfig, runner_argv: list[str], *, worker_id: str = "host-1", pool: str = "host", kinds: list[str] | None = None, resolver=None, publisher=None, now=time.time, sleep=time.sleep)`（`kinds=None` → `["assemble", "burn_subtitles", "transcribe_candidate"]`；`asr_resident` 参数 Task 6 追加）
  - per-worker 锁：`Path(jobs.lock_path).parent / f"worker-{worker_id}.lock"`
  - CLI：`remote-worker [--worker-id ID] [--pool POOL] [--kinds K1,K2]`
- Consumes: T1 `claim_next(kinds=, worker_id=)`；T2 `heartbeat(worker_id=, pool=)` / `recover(worker_id=)`

- [ ] **Step 1: 失败测试**（追加到 `tests/test_worker_supervision.py`）
  - `test_worker_lock_is_per_worker_id`：不同 `worker_id` 均可 `start()`；相同 id 抛 `AlreadyRunning`。
  - `test_two_workers_claim_different_jobs`：两 Worker 各领一条，`job.worker_id` 正确。
  - `test_recover_scoped_to_worker_id`：只清 w1 的行。
  - `test_security_log_rotation_race_is_nonfatal`：并发 `start()` 不抛。
  - `test_remote_worker_cli_accepts_worker_options`：CLI 参数透传到 Worker。
  - 更新既有 `test_second_instance_rejected`（`tests/test_worker_supervision.py:351`）：持锁路径改 `tmp_path / "worker-host-1.lock"`。

- [ ] **Step 2: 跑测试确认失败**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q tests/test_worker_supervision.py'`
  Expected: FAIL

- [ ] **Step 3: 实现**：`pool` / `kinds` 参数；`run_once` 用列表领取；`recover()` 孤儿清理过滤 `j.worker_id == self.worker_id`；锁路径按 Interfaces；轮转 try/except；CLI argparse 透传。

- [ ] **Step 4: 通过 + 全量（兼容回归）**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q --deselect tests/test_deploy_units.py::test_systemd_units_parse'`
  Expected: 全量绿

- [ ] **Step 5: Commit**
  ```bash
  git add videocraft_core/worker.py videocraft_core/cli.py tests/test_worker_supervision.py
  git commit -m "feat(worker): 多 worker 实例化（per-worker 锁/归属恢复/CLI 参数）"
  ```

---

### Task 4: selfcheck 池明细与决策 B 双口径（ticket 02）

**遵循 ADR-0004，不得替换方案。** 容器化 `core_ok` / `asr.status` 由 asr 池状态推导；A7 不变，mcp 容器无 GPU 设备与模型目录可见性。

**Files:**
- Modify: `videocraft_core/remote_config.py`（`[jobs] pools` 键）
- Modify: `videocraft_core/jobs.py`（删除 T2 的 `worker_status` 薄包装）
- Modify: `mcp/videocraft_mcp/tools.py`
- Test: `tests/test_remote_tools.py`、`tests/test_remote_config.py`、`tests/test_cli_remote.py`、`tests/test_worker_supervision.py`

**Interfaces:**
- Produces:
  - `[jobs] pools = {encode = 2, asr = 1}`（键 ⊆ `{encode,asr}`，值 int 1–8；`JobsConfig.pools: dict[str, int] | None`；**缺失 = None = 兼容模式 / 宿主 systemd**）；`_ALLOWED["jobs"]` 增 `"pools"`
  - 部署形态判定：`deployment = "container" if ctx.rc.jobs.pools is not None else "host"`（compose 部署配该键，systemd 基线无该键；与 Worker 的 `--pool` 命令行一致）
  - `@property ToolContext.worker_status(self) -> dict`（保持 property：`tools.py:109-112` 现为属性，`161/478/536` 属性访问）：`{"alive", "pid", "age_ms", "current_job_id", "started_at", "pools"}`；兼容模式 `alive` = 任一存活（旧语义），配置模式 = 所有已配置池 `alive ≥ 1`；`pools = {池名: {"configured", "alive", "workers": [{"worker_id", "current_job_id", "model_ready"}]}}`
  - `selfcheck_remote` 输出（字段类型与 `asr.status` 枚举不变）：
    - `out["pools"]` = 视图 `pools`；`out["worker"]` = 视图（顶层 `worker.alive` 保留）；`out["version"] = os.environ.get("VC_GIT_SHA")`；`out["deployment"]` 如上；`out["all_ok"] = out["core_ok"]`（纯加法）
    - 容器化模式：`core_ok = core_checks_ok and asr_ready`，其中 `core_checks_ok = all(v["ok"] for k,v in tasks.selfcheck(...) 的 report.items() if k not in ("gpu","media_pool"))`（mcp 容器内无 GPU / media_root 探测，靠 ffmpeg/NVENC 在册、deps、presets、roots），`asr_ready = any(r["alive"] and r["model_ready"] for r in worker_rows if r["pool"]=="asr")`；`capabilities.asr.status = "configured" if asr_ready else "unavailable"`
    - 兼容模式：`core_ok = report["all_ok"]`（含 gpu/media_pool，现状）、`asr.status = asr_capability(ctx.cfg)` 原逻辑；行为逐字段回归
    - `worker_warning = "WORKER_UNAVAILABLE"` 当 `worker.alive` false（触发逻辑现状不变）
  - 模块常量 `KIND_POOL = {"assemble":"encode", "burn_subtitles":"encode", "transcribe_candidate":"asr", "strict_subtitles":"asr"}`
  - submit 逐池 warning：配置模式按 `KIND_POOL` 查池追加 `worker_warning`（纯加法，`ok:true` 不变）；**兼容模式现状**：只有 `submit_assemble` 全局无存活时 warn，transcribe / burn 永不 warn
  - 删除 `JobStore.worker_status` 薄包装后，`tools.py` property / `test_cli_remote.py` / `test_worker_supervision.py` 调用点改走 `worker_rows`

- [ ] **Step 1: 失败测试**
  - `tests/test_remote_config.py::test_pools_key_parses_and_validates`：合法解析 / 未知池名 / 越界值 `RemoteConfigError` / 缺省 None。
  - `tests/test_remote_tools.py`：
    - `test_selfcheck_pools_structure_config_mode`：`pools` 逐字段（含 `model_ready`）+ `worker.alive` + `version` + `deployment=="container"`。
    - `test_selfcheck_container_core_ok_from_asr_pool`：asr 池有存活且 `model_ready=True` → `core_ok/all_ok true`、`asr.status=="configured"`，即使 monkeypatch `tasks.selfcheck` 的 `gpu/media_pool` 为 false（决策 B 核心断言，A8）。
    - `test_selfcheck_asr_not_ready_flips_core_ok`：asr 池无存活或 `model_ready=False` → `core_ok false`、`asr.status=="unavailable"`。
    - `test_selfcheck_compat_mode_unchanged`：无 `pools` 键 → `deployment=="host"`、`core_ok==report["all_ok"]`（gpu/media_pool 参与）、`asr.status` 走 `asr_capability` 原逻辑；`test_submit_warns_when_worker_unavailable` 保持绿。
    - `test_compat_mode_transcribe_burn_never_warn`：兼容模式 transcribe / burn 提交不带 `worker_warning`。
    - `test_submit_warning_is_pool_scoped`：配置模式 encode 活 / asr 死时，transcribe 带 warning、assemble 无 warning。
  - 更新 ctx fixture / 既有 `worker_status` 桩到新视图（property 形态不变）。

- [ ] **Step 2: 跑测试确认失败**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q tests/test_remote_tools.py tests/test_remote_config.py tests/test_cli_remote.py tests/test_worker_supervision.py'`
  Expected: FAIL

- [ ] **Step 3: 实现**（按 Interfaces；`selfcheck_remote` 在容器化模式过滤 `gpu`/`media_pool` 两项但保留其余项全集；`asr_capability` 原函数不改，兼容模式照常调用）

- [ ] **Step 4: 通过 + 全量**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q --deselect tests/test_deploy_units.py::test_systemd_units_parse'`
  Expected: 全量绿

- [ ] **Step 5: Commit**
  ```bash
  git add videocraft_core/remote_config.py videocraft_core/jobs.py mcp/videocraft_mcp/tools.py tests/test_remote_tools.py tests/test_remote_config.py tests/test_cli_remote.py tests/test_worker_supervision.py
  git commit -m "feat(mcp): selfcheck pools 与按部署形态推导 core_ok/asr.status"
  ```

---

### Task 5: strict_subtitles 队列化（ticket 03 前半）

**遵循 ADR-0004，不得替换方案。** 工具签名 / 超时 / 成功响应结构 / 错误码不变。

**Files:** Modify: `videocraft_core/runner.py`、`videocraft_core/worker.py`、`mcp/videocraft_mcp/tools.py`；Test: `tests/test_runner.py`、`tests/test_worker_asr.py`、`tests/test_remote_tools.py`

**Interfaces:**
- `runner.run_strict_job(job_dir: str | Path, *, cfg: Config | None = None) -> dict[str, Any]`：读 `job-request.json` `{"video_path","text"}` → 临时 storyboard yaml → `tasks.strict_subtitles` → payload `{"file": srt, "cues", "duration", "transcribed", "warnings"}`（**无 `"srt"` 键**，镜像 `run_burn_job`，`"file"` 即 SRT 主产物）
- `runner.main` `--kind` choices 增 `"strict_subtitles"`；`Worker._execute` strict 分支 resolve → 写 `job-request.json` → runner `--kind strict_subtitles` → `_finish_from_exit`
- `_finish_from_exit(..., fail_code: str = "ASSEMBLE_FAILED")`；strict 传 `"SUBTITLE_FAILED"`
- `strict_subtitles_remote`：校验原样；`job_id = ctx.store.create_strict(...)` 后同步等待——`deadline = time.monotonic() + ctx.timeout - 1.0`，每 0.5s 轮询 `ctx.store.get(job_id)`；`succeeded` → `_ok(srt_uri=job.result["output_uri"], cues=…, duration=…, transcribed=…, warnings=…, status="needs_review")`；`failed` → `ctx.err(job.error_code or "SUBTITLE_FAILED", …)`；`cancelled` → `ctx.err("JOB_CANCELLED", f"job_id={job_id}")`；超时 → `ctx.err("TOOL_TIMEOUT", f"job_id={job_id}; task continues and will publish")`
- Consumes: T1 `create_strict -> str`；T4 `KIND_POOL`

- [ ] **Step 1: 取 strict 基线（实施期，spec Testing Decisions）**：改动前经 ssh stdin 在 dev 跑当前 `tasks.strict_subtitles`（`话术/2.MP4` + 固定基线文本），SRT 与计数落 `dev:/root/projects/videocraft/var/baseline/strict-baseline/`，计数登记客户端 progress.md Evidence；删本地临时脚本。
- [ ] **Step 2: 失败测试**：`test_run_strict_job_writes_result`（payload 无 `"srt"` 键）；`test_worker_runs_strict_and_publishes_srt`（job succeeded、URI 正确、无 `.srt.srt`）；`test_strict_tool_contract_via_queue`（响应字段逐项对旧契约）；`test_strict_tool_timeout_returns_job_id_and_task_continues`（TOOL_TIMEOUT detail 含 job_id、任务仍 succeeded 并发布）；`test_strict_tool_failed_job_maps_error_code`（SUBTITLE_FAILED）；`test_strict_tool_cancelled_job_returns_job_cancelled`。
- [ ] **Step 3: 跑测试确认失败**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q tests/test_runner.py tests/test_worker_asr.py tests/test_remote_tools.py'`
  Expected: FAIL
- [ ] **Step 4: 实现**（等待循环放 handler 内，内层 deadline 早 1.0s 使带 job_id 的 TOOL_TIMEOUT 胜出；`_run_heavy` 外层 timeout 仅兜底）
- [ ] **Step 5: 通过 + 全量**：`.venv/bin/python -m pytest -q --deselect tests/test_deploy_units.py::test_systemd_units_parse` → 全量绿
- [ ] **Step 6: dev 冒烟（A4 dev）**：临时 py 脚本经 ssh stdin，显式 `VIDEOCRAFT_MODEL_DIR=/root/projects/videocraft/.runtime/models`（dev 唯一副本在 `/home/videocraft/.cache/huggingface/hub/`），起 asr Worker + 进程内调 handler → 180s 内 `needs_review`、cues ±0、warnings 语义不变。dev 无 `[caption]` 段默认 CPU，85s 素材可能逼近上限：素材与断言按 spec 冻结不改，逼近上限时临时 `[caption] device="cuda" compute_type="float16"` 复跑并记录两种口径，live A4 走 CUDA。
- [ ] **Step 7: Commit**
  ```bash
  git add videocraft_core/runner.py videocraft_core/worker.py mcp/videocraft_mcp/tools.py tests/test_runner.py tests/test_worker_asr.py tests/test_remote_tools.py
  git commit -m "feat(mcp): strict_subtitles 队列化（同步等待契约不变）"
  ```

---

### Task 6: asr 常驻模型与 `model_ready` 上报（ticket 03 后半）

**遵循 ADR-0004，不得替换方案。** spec 裁定「实现按 runner 现有结构择小」：worker-asr 维持一个 `runner --serve` 子进程（进程内常驻模型），每任务经 stdin/stdout 行协议交接；取消时组杀、下个任务前重拉。常驻模型**只在 asr 容器内**，MCP 容器不挂模型目录（决策 B）。

**Files:** Modify: `videocraft_core/tasks.py`、`videocraft_core/runner.py`、`videocraft_core/worker.py`、`videocraft_core/cli.py`；Create: `tests/fake_serve_runner.py`；Test: `tests/test_runner.py`、`tests/test_worker_asr.py`

**Interfaces:**
- `tasks._load_whisper`：模块级缓存 `_WHISPER_CACHE: dict[tuple[str,str,str], Any]`，键 `(模型 ref, device, compute_type)`
- `runner.main(["--serve"])`：启动即预热 `tasks._load_whisper(cfg, cfg.caption.get("model","small"), cfg.caption.get("device","cpu"))`；预热成功后 stdout 首行写 `{"event":"ready","model":"<name>"}` 并 flush（**模型就绪信号，决策 B 的 `model_ready` 来源**）；随后循环读 stdin 每行 JSON `{"job_id","job_dir","kind"}` → 按 kind 调 `run_transcription_job` / `run_strict_job`（写 `runner-result.json`）→ stdout 回 `{"job_id","rc"}`（flush）；EOF / 异常退出非零
- `Worker.__init__` 增 `asr_resident: bool = False`；asr kind 且开启时：`_ensure_resident_runner()`（`[*runner_argv, "--serve"]`，`start_new_session=True`，pipes）→ **先读 ready 行，读到前心跳 `model_ready=False`，读到后 `True`** → 发任务行 → `_run_resident(job)` 读结果行（监督循环刷心跳、检查取消 / deadline，复用 `_supervise` 节奏）→ rc 走既有 finish 路径；取消 / 崩溃（EOF）→ `terminate_group(runner pgid)`、心跳置回 `model_ready=False`、标记重生；`backfill_runner` 记常驻 runner 的 pid/pgid/starttime
- CLI：`remote-worker --asr-resident`
- Consumes: T5 `run_strict_job`；T2 `heartbeat(model_ready=)`

- [ ] **Step 1: 失败测试**：`test_load_whisper_caches_per_key`（同键两次只构造一次）；`test_serve_protocol_processes_jobs`（进程内 `main(["--serve"])`，feed 两行 stdin，断言首行 ready 事件 + 两行响应 + `runner-result.json`）；`test_resident_runner_two_jobs_without_reload`（重拉次数 == 1，两任务 succeeded）；`test_cancel_kills_resident_group_and_respawns`（组杀语义 + `model_ready` 先 True 后重拉再 True）；`test_resident_runner_crash_fails_job`（crash 时 `model_ready=False`、下个任务正常）。
- [ ] **Step 2: 跑测试确认失败**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q tests/test_runner.py tests/test_worker_asr.py'`
  Expected: FAIL
- [ ] **Step 3: 实现**（协议与重生集中在 `worker.py` 新私有方法；encode kind 的每任务 spawn 路径不动）
- [ ] **Step 4: 通过 + 全量**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && .venv/bin/python -m pytest -q --deselect tests/test_deploy_units.py::test_systemd_units_parse'`
  Expected: 全量绿
- [ ] **Step 5: dev 冒烟（A5 dev）**：临时 py 脚本经 ssh stdin（显式 `VIDEOCRAFT_MODEL_DIR=…`），起 asr Worker（`--asr-resident --pool asr --kinds transcribe_candidate,strict_subtitles`）→ 连续两次 transcribe（两次独占输出）双 succeeded；第二次 `created_at → finished_at` ≤ 30s；无任务期间 `nvidia-smi --query-compute-apps` 可见 asr 容器内常驻 python（dev CPU 口径改验缓存命中 / 进程存活，CUDA 口径留 Task 11）。**A5 预登记 ruling**：墙钟逼近 30s 且宿主负载干扰时排除干扰复测再判，断言不改。
- [ ] **Step 6: Commit**
  ```bash
  git add videocraft_core/tasks.py videocraft_core/runner.py videocraft_core/worker.py videocraft_core/cli.py tests/fake_serve_runner.py tests/test_runner.py tests/test_worker_asr.py
  git commit -m "feat(worker): asr 常驻模型（runner --serve 就绪信号与组杀重生）"
  ```

---

### Task 7: 镜像与构建（ticket 04 前半）

**遵循 ADR-0004，不得替换方案。** 镜像内容对齐宿主粘合层；mcp 无 GPU 注入（决策 B）。

**Files:** Create: `deploy/Dockerfile`、`deploy/requirements-frozen.txt`（实施时 dev venv `pip freeze`）、`deploy/build-image.sh`

**Interfaces:**
- 镜像 `videocraft:<完整 40 位 commit SHA>`；build arg `GIT_SHA` → ENV `VC_GIT_SHA`（T4 `version` 字段，A10）
- 布局：`/opt/videocraft`（代码 + presets + `.venv`，属主 `999:996`）；`python:3.11-slim` + apt `ffmpeg` **+ `fonts-noto-cjk`**（`tasks.assemble` 在 `tasks.py:1260` 无条件 `_font_path`）；`RUN mkdir -p /data/media`（`tasks.selfcheck` media_pool 查 `.is_dir()`）+ `RUN ln -sfn /data/media /opt/videocraft/assets`（宿主实测符号链接）；`pip freeze` 含 nvidia-* CUDA wheel（`_preload_cuda_libs` 的 glob 依赖同布局）
- `build-image.sh`：`docker build --build-arg GIT_SHA=$(git rev-parse HEAD) -t videocraft:$(git rev-parse HEAD) deploy/`

- [ ] **Step 1: 宿主安装 docker + nvidia-container-toolkit**：`apt-get install -y docker.io docker-compose-v2`；按官方源装 toolkit；`nvidia-ctk runtime configure --runtime=docker && systemctl restart docker`；验证 `docker info | grep nvidia`。
- [ ] **Step 2: 写三个文件**（按 Interfaces；字体 / `/data/media` / `assets` 链接都进 Dockerfile）
- [ ] **Step 3: 构建可重复验证**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && bash deploy/build-image.sh && bash deploy/build-image.sh'`
  Expected: 两次成功、同 tag
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && docker run --rm --gpus all videocraft:$(git rev-parse HEAD) .venv/bin/python -c "import ctranslate2, faster_whisper; print(\"imports ok\")"'`
  Expected: `imports ok`
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && docker run --rm --gpus all videocraft:$(git rev-parse HEAD) ffmpeg -hide_banner -encoders 2>/dev/null | grep -c nvenc'`
  Expected: ≥ 1
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && docker run --rm videocraft:$(git rev-parse HEAD) .venv/bin/python -c "from videocraft_core import tasks; print(tasks._find_font(\"bold\"))"'`
  Expected: `/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc`（非 None）
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && docker run --rm videocraft:$(git rev-parse HEAD) sh -c "test -d /data/media && echo MEDIA_POOL_OK"'`
  Expected: `MEDIA_POOL_OK`
- [ ] **Step 4: A10 tag 验证**
  Run: `ssh ZZZ.Video 'cd /root/projects/videocraft && [ "$(git rev-parse HEAD)" = "$(docker images --format "{{.Tag}}" videocraft | head -1)" ] && echo TAG_OK'`
  Expected: `TAG_OK`
- [ ] **Step 5: Commit**
  ```bash
  git add deploy/Dockerfile deploy/requirements-frozen.txt deploy/build-image.sh
  git commit -m "feat(deploy): 单镜像多入口与 SHA tag 构建"
  ```

---

### Task 8: compose 栈、宿主挂载常驻化与 A7 隔离实证（ticket 04 后半）

**遵循 ADR-0004，不得替换方案。** mcp 容器无 GPU 注入、不挂模型目录（A7 原样，决策 B）。

**Files:** Create: `deploy/docker-compose.yml`、`deploy/videocraft-compose.service`；Modify: 宿主 `/etc/fstab`（三行移除 `,x-systemd.automount,x-systemd.idle-timeout=0`，来源机制不变）

**Interfaces:**
- **网络**：全栈 `network_mode: host`（toml `[mcp_http] host = "192.168.88.4"` 在 bridge netns 不存在、且无端口 env 覆盖代码）；**不写 `ports` 行**。测试环境 toml `port = 8000` 绑 LAN IP；dev 栈用仅改 `port = 8001` 的 toml 副本避开宿主常驻 MCP；`allowed_hosts = ["192.168.88.4:*"]` 两端口通用；worker 不监听端口
- compose 服务：`videocraft-mcp`（`mcp --transport streamable-http`，**无 GPU / 无模型 bind**）；encode ×2（`--worker-id zzz-encode-N --pool encode --kinds assemble,burn_subtitles`，capabilities `[gpu, video, utility]`）；asr ×1（`--worker-id zzz-asr-1 --pool asr --kinds strict_subtitles,transcribe_candidate --asr-resident`，capabilities `[gpu, compute, utility]`）
- 全部容器：`user: "999:996"`、`read_only: true`、tmpfs `/tmp` 与 work_dir、`env_file: /etc/videocraft/remote.env`、bind `${VC_HOST_ROOT}/var/remote:/opt/videocraft/var/remote`（rw）、`${VC_LOCAL_TOML}:/opt/videocraft/videocraft.local.toml`（ro；dev = `.runtime/dev.videocraft.local.toml`，test = 常规 toml）；asr 另挂 `${VC_HOST_ROOT}/.runtime/models:/srv/models:ro` + `VIDEOCRAFT_MODEL_DIR=/srv/models`
- NAS bind 按池最小挂载（mcp raw ro+projects rw+output rw；encode raw ro+output rw；asr raw ro+projects rw）
- `deploy/videocraft-compose.service`：`RequiresMountsFor=/mnt/nas/raw /mnt/nas/projects /mnt/nas/output`、`After=docker.service network-online.target`、`ExecStart=docker compose --env-file /etc/videocraft/compose.env -f /opt/videocraft/deploy/docker-compose.yml up -d`、`RemainAfterExit=yes`、`ExecStop=… down`（`compose.env` 只放 `VC_HOST_ROOT` / `VC_LOCAL_TOML`，无令牌）

- [ ] **Step 1: fstab 常驻挂载改造**：备份 fstab → 三行删 automount 选项 → `daemon-reload` → stop 三个 automount → start 三个 .mount；`findmnt /mnt/nas/raw` 验证；测试环境 systemd 双单元不受影响。
- [ ] **Step 2: dev 模型副本**：`mkdir -p /root/projects/videocraft/.runtime/models/faster-whisper-small`，从 `/home/videocraft/.cache/huggingface/hub/models--Systran--faster-whisper-small/snapshots/<hash>/` 拷 `model.bin` 等（root 家目录无缓存），属主 999:996。
- [ ] **Step 3: 写 compose / systemd 单元 / dev toml 副本**：副本 `cp videocraft.local.toml .runtime/dev.videocraft.local.toml`，**仅**改 `port = 8001`（`/.runtime/` 已 gitignore）。
- [ ] **Step 4: dev 栈 + A7 断言**
  Run: `VC_HOST_ROOT=/root/projects/videocraft VC_LOCAL_TOML=/root/projects/videocraft/.runtime/dev.videocraft.local.toml docker compose -f deploy/docker-compose.yml up -d`
  然后：`docker exec videocraft-mcp sh -c 'ls /dev/nvidia*'` → exit 非零；mcp 写 raw 根 → RO/EACCES；encode-1 写 projects 根 → 同拒；mcp `touch /x` → rootfs 只读失败。
- [ ] **Step 5: NAS 挂载依赖验证（两条断言）**：(a) 本任务静态验证 `systemd-analyze verify deploy/videocraft-compose.service` + `RequiresMountsFor` 含三挂载点；功能性「未挂载拒绝启动」放 Task 10 Step 4；(b) 手动 up 路径：`systemctl stop mnt-nas-raw.mount` → `docker compose up` 依赖 raw 的服务，docker 会建空目录而**不失败退出**，改验容器内 `findmnt -T /mnt/nas/raw` 非 CIFS / selfcheck `roots.raw.ok` false → 立即 `docker compose down` 清空目录 bind → 恢复挂载。均在测试环境空闲时段。
- [ ] **Step 6: dev 全链路冒烟**：经 8001 MCP 提交一个 transcribe + 一个最小 assemble → 双 succeeded、产物发布到 dev 命名空间（验字体 / 目录 / NVENC / 模型粘合）。
- [ ] **Step 7: 清理 + Commit**
  ```bash
  docker compose down
  git add deploy/docker-compose.yml deploy/videocraft-compose.service
  git commit -m "feat(deploy): compose 五容器栈与 NAS mount 守护单元"
  ```

---

### Task 9: 契约与文档同步（ticket 05，客户端工作目录 `d:\yecll\Documents\LocalCode\VideoCraft`）

**遵循 ADR-0004，不得替换方案。** 契约编辑源唯一：`docs/agents/editing-mcp-capability-matrix.md`；随包副本按下次插件发布闸门同步（spec Out of Scope）。

- [ ] **Step 1: 契约编辑源增量**：`pools` / `WORKER_UNAVAILABLE` 逐池口径 + 决策 B 口径——`all_ok` / `deployment` 纯加法；容器化 `core_ok` / `asr.status` 由 asr 池 `model_ready` 推导；兼容模式现状不变；字段类型 / 枚举 / 工具签名不变；`strict_subtitles` 条目注明队列化但签名 / 超时 / 响应 / 错误码不变。
- [ ] **Step 2: `AGENTS.md` 环境现状**：compose 五容器（mcp 无 GPU + encode ×2 + asr ×1）、镜像 tag = HEAD SHA、NAS 常驻挂载、`var/remote/` bind。
- [ ] **Step 3: skills 核对**：grep `.agents/skills/videocraft-cut-decision/SKILL.md` 与 `.agents/skills/videocraft-edit/SKILL.md` 的 selfcheck 字段引用，确认无过时表述。
- [ ] **Step 4: 验证**
  Run: `Select-String -Path docs/agents/editing-mcp-capability-matrix.md -Pattern "pools|deployment|model_ready|WORKER_UNAVAILABLE" | Measure-Object | Select Count`
  Expected: 命中 > 0；两个 SKILL.md 无「单实例 Worker」类过时表述。（本任务不 commit：客户端工作目录本轮不作为 git 仓库操作。）

---

### Task 10: 测试环境切换与回滚演练（ticket 06）

**遵循 ADR-0004，不得替换方案。** 回滚目标 = systemd 双单元基线（决策 B 兼容模式口径必须在此路径成立）。

- [ ] **Step 1: preflight**：test checkout 干净；两 checkout 既有历史分叉（AGENTS.md 2026-11-12），先 diff 比对改动文件，一致则 `git -C /opt/videocraft fetch /root/projects/videocraft main && git -C /opt/videocraft reset --mixed FETCH_HEAD`，不一致停下报告用户；开发 HEAD 以执行时 `git -C /root/projects/videocraft rev-parse HEAD` 为准；复核 T1–9 全提交、dev 全量绿。
- [ ] **Step 2: 备份（2026-11-07 模式）**：`/root/deploy-backups/videocraft-<ts>/` 收录两单元、toml、fstab、HEAD/status、改动文件 sha256、服务态。
- [ ] **Step 3: 镜像与模型**：在 `/opt/videocraft` 跑 `build-image.sh` → tag == HEAD；`/opt/videocraft/.runtime/models/faster-whisper-small/` 从 `~videocraft/.cache/huggingface/hub/models--Systran--faster-whisper-small/snapshots/*/` 拷入（属主 999:996）；`compose.env` 写 `VC_HOST_ROOT=/opt/videocraft`、`VC_LOCAL_TOML=/opt/videocraft/videocraft.local.toml`。
- [ ] **Step 4: 切换**：安装 `videocraft-compose.service` → `daemon-reload` → **功能性挂载依赖检查**（空闲时段 stop `mnt-nas-raw.mount` → `systemctl start videocraft-compose` 期望失败 → 恢复挂载）→ `disable --now` 旧双单元 → `enable --now videocraft-compose` → `docker compose ps` 五容器 Up。
- [ ] **Step 5: A10 + A1（终态；完整调用供 Step 6 / Task 11 引用）**
  Run: `ssh ZZZ.Video 'set -a; . /etc/videocraft/remote.env; set +a; bash /opt/videocraft/scripts/videocraft accept-remote --url http://192.168.88.4:8000/mcp --media nas://raw/完成/广汽丰田-汉兰达-测试1/话术/2.MP4 --output nas://output/test/accept-videocraft-$(date +%Y%m%d-%H%M%S).mp4 --timeout 300 --out /tmp/accept-$(date +%Y%m%d-%H%M%S).json'`
  Expected: `summary` 12/12 PASS、`fail=0`/`skip=0`、exit 0，报告 `/tmp/accept-*.json`；selfcheck `all_ok:true`（= `core_ok`）、`version` == 镜像 tag == HEAD（40 位 SHA）；`deployment:"container"`、`core_ok:true`、`asr.status:"configured"`（asr 池 `model_ready` 推导；mcp 容器仍无 GPU 设备 / 模型目录）。
- [ ] **Step 6: 回滚演练（A11）**：compose down → 从备份还原两单元 / toml / fstab → `daemon-reload` → 起旧双单元 → selfcheck `all_ok:true`（兼容模式口径：gpu/media_pool 参与）且重跑 Step 5 完整 accept 调用 12/12 → 再切回 compose 终态（重跑 Step 4–5）。
- [ ] **Step 7: 台账**：备份目录 / sha256 落位；progress.md Evidence 记回滚演练与终态摘要，G2/G5 门禁行不动。

---

### Task 11: live 验收与台账回写（ticket 07）

**遵循 ADR-0004，不得替换方案。** 全部断言在测试环境 compose 终态执行；MCP 调用类用本地临时 py 脚本经 `ssh ZZZ.Video 'python3 -'` 喂入，用完删除。

- [ ] **Step 1: A1**：重跑 Task 10 Step 5 完整调用 → 12/12 PASS。
- [ ] **Step 2: A3**：同时提交两个 assemble（汉兰达素材、最小 storyboard、独占输出）→ 采样存在两 job 同 `running` → 双 succeeded、各自发布。
- [ ] **Step 3: A4 strict**：`话术/2.MP4` + T5 基线文本 → 180s 内 `ok:true`、`status:"needs_review"`、cues ±0、warnings 语义不变。注记：直连 MCP 的脚本客户端超时须 ≥ 180s（test toml `sync_tool_timeout_seconds=180`），否则客户端先超时拿不到响应。
- [ ] **Step 4: A5 常驻模型**：连续两次 transcribe（独占输出）双 succeeded；第二次 `created_at → finished_at` ≤ 30s；无任务期间 `nvidia-smi --query-compute-apps` 可见 asr 容器常驻 python。**A5 预登记 ruling**：宿主负载干扰逼近阈值时排除干扰复测再判，断言不改。
- [ ] **Step 5: A6 优先级**：先提交长 transcribe 占池，紧接提交短 strict → strict 180s 内返回。注记：按 spec 场景断言，1s 轮询下长任务可能已被 claim，优先级逻辑由 T1 单测覆盖，场景与断言不改。
- [ ] **Step 6: A7 隔离**：复跑 Task 8 Step 4 四条 `docker exec`（mcp 无 `/dev/nvidia*` 原样）。
- [ ] **Step 7: A8 selfcheck 池口径（决策 B）**：`all_ok:true` / `core_ok:true` / `pools` 明细 / `worker.alive:true` / `deployment:"container"` / `asr.status:"configured"`；`docker stop videocraft-worker-asr-1` → transcribe 提交带 `WORKER_UNAVAILABLE`、assemble 照常受理、`worker.alive:false`、`core_ok:false`、`asr.status:"unavailable"`；重启后全部恢复（`model_ready` 重新置位）。
- [ ] **Step 8: A9 故障域**：两 encode 各一 running 时 `docker kill videocraft-worker-encode-1` → 其任务按 `interrupted` 收敛，encode-2 任务照常 succeeded。
- [ ] **Step 9: A10**：`git -C /opt/videocraft rev-parse HEAD` == 运行镜像 tag == selfcheck `version`（40 位 SHA）。
- [ ] **Step 10: A12 台账与清理**：NAS 本次产物无 `.partial` / 临时残留；progress.md Evidence 逐断言写摘要（含回滚与决策 B 口径），G5 待签核；不动 G2 行。

---

## Self-Review（writing-plans 五项）

1. **Spec coverage**：Implementation Decisions 全条 → T1–T9（决策 B 的 `core_ok` / `asr.status` 口径 → T2/T4/T6/T9/T11；A7 不变 → T8/T11；A1 全参命令 → T10/T11）；A1–A12 经断言覆盖表 12/12 映射；Out of Scope 未夹带。
2. **Step scan**：每步「命令 + 期望输出」或「签名 + 钉死值」；无 TBD / 模糊验证。
3. **Type consistency**：`claim_next(kinds=, worker_id=)`（T1→T3/T5）、`heartbeat(worker_id=, pool=, model_ready=)`（T2→T3/T6）、`worker_rows`（T2→T4）、`create_strict -> str`（T1→T5）、`worker_status` 为 property（T4）、`{"event":"ready"}` 行协议（T6→T2/T4）、`KIND_POOL` / `pools` / `VC_GIT_SHA` / `deployment`（T4）、`network_mode: host` + `VC_LOCAL_TOML`（T8→T10）——交叉核对一致。
4. **Review Focus**：5 条均钉到对应任务（T1/T2、T3/T4、T5、T3、T4/T8）。
5. **Proportion**：代码块仅测试名 / 断言 / 命令，无实现体转写。

## G1 重走交接说明

本 plan 以 G1 重走版 spec（决策 B）为唯一输入，**G1 人签核通过后方进入 G2**；G2 字段映射核对表 6 项在签核时逐项呈现，结论只记 `.scratch/videocraft-isolation/progress.md` 门禁一行，不改 plan、不回填 spec。`review-02` 中已接受的实施细节（B1/B2/B4、H1–H3、M1–M6、L1/L3–L5）保留在本 plan 相应任务内；被拒的路线 A（GPU utility 注入 / mcp 模型 bind）未写入。
