# A8 试点判定口径修订 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 把两周 Go / No-Go 判定收敛到显式的试点名单、统一的试点起始时间与 A3 审计排除清单，且不改代码、CLI、schema、审计元数据或 ADR。

**Architecture:** 本计划只改本地 Markdown 台账并运行只读查询：`01-freeze-baseline` 冻结三件事实供后续引用，`02-a8-assertions` 把 spec 中的命令与期望输出逐字落到台账。远端 SQLite 数据库是唯一判定数据源，PowerShell 经 SSH 调用 Python 从 stdin 读取 SQL，不引入新工具。

**Tech Stack:** PowerShell 7、OpenSSH 客户端、远端 `python3` + `sqlite3` 标准库、本地 Markdown（`.scratch/`，不入库）。

**Spec:** `.scratch/videocraft-pilot-a8-calibration/01-a8-calibration-spec.md`

## 术语速查

- **试点名单**：Go / No-Go 判定中参与统计的试点用户集合，显式登记 ID；排除 admin、历史验收账号与一次性诊断账号；人数不足阈值时输出「未达判定条件」而非 No-Go。
- **试点起始时间**：`2026-12-06T00:00:00Z`；审计 `created_at` 秒 `1796515200`，任务 `created_at` 毫秒 `1796515200000`。
- **A3 审计排除清单**：审计 id `211/212/213/214/215/217`，记为 A3 验收介入，不计入 A8-3。
- 其余术语见 `GLOSSARY.md`「多用户网页访问」节。

## Global Constraints

- 试点名单当前为 colin `23b4d947d7694dfead5ff52adab2019f`、lianlian `8e1db973d4ce492480a8d243e3101f70`；新增用户须在 `user add` 时追加到 `.scratch/videocraft-pilot-expansion/progress.md`，判定查询使用同一份名单。
- 试点起始时间固定为 `2026-12-06T00:00:00Z`；秒 `1796515200`、毫秒 `1796515200000`。
- A8-1 阈值 `>=3` 名 owner、每人 `>=2` 个成功任务；A8-2 成功率 `>=90.0`；A8-3 每 target `<=1`。
- 不改代码、CLI、schema、审计元数据；不新增报表工具；不新增 ADR。
- 遵循 ADR-0008：项目/任务归属与公平队列语义不变，Web 控制面认证/生命周期行为不改 MCP 12 工具签名、URI 或错误码。
- 遵循 ADR-0004 版本策略：镜像 tag = 合入 commit 完整 40 位 SHA；本票版本断言为 40 位 exact。
- 远端没有 `sqlite3` CLI；所有 SQL 必须经 PowerShell stdin 管道喂给 `python3 -c`，并先设置 `$OutputEncoding=[Text.UTF8Encoding]::new($false)` 避免 BOM。
- `.scratch/` 不入库；本计划不包含 git commit 步骤（用户未授权提交）。

## Review Focus

- 历史 `vcacc*` 账号的 3 个成功任务误入 A8-1/A8-2 → 由 Task 2 的显式名单查询钉住。
- A3 补验 6 条 `user.reset_password` 误入 A8-3 → 由 Task 2 的 `id not in (...)` 断言钉住。
- 审计秒与任务毫秒混用导致时间窗错位 → 由 Task 1 冻结两个数值、Task 2 分别使用对应字段钉住。
- 名单不足 3 人时误判 No-Go → 由 Task 1 / Task 2 的 A0 前置与「未达判定条件」输出钉住。
- PowerShell BOM / 远端无 `sqlite3` CLI 导致命令不可执行 → 由 Task 2 RED 阶段的 Python stdin 自检钉住。

---

### Task 1: 固化试点判定基线

**Files:**
- Modify: `.scratch/videocraft-pilot-expansion/progress.md`
- Verify: `GLOSSARY.md`（术语已由阶段一写入，本任务只验证不重写）

**约束：遵循 ADR-0008**——项目/任务归属与公平队列语义不变；不修改 MCP 12 工具签名、URI 或错误码。

**Interfaces:**
- Consumes: spec 的 Implementation Decisions 与 A3 补验审计 id。
- Produces: `.scratch/videocraft-pilot-expansion/progress.md` 中标题为 `## Go / No-Go 判定基线` 的小节，供 Task 2 引用名单、时间窗与排除清单。

- [ ] **Step 1: RED — 定位未冻结基线**

Run: `grep -c "^## Go / No-Go 判定基线" .scratch/videocraft-pilot-expansion/progress.md`
Expected: `0`

同时采集当前值（后续步骤沿用同一 PowerShell 会话的 `$OutputEncoding`）：

```powershell
$OutputEncoding=[Text.UTF8Encoding]::new($false)
"select count(*) from users where id in ('23b4d947d7694dfead5ff52adab2019f','8e1db973d4ce492480a8d243e3101f70') and status='active';" | ssh ZZZ.Video 'python3 -c "import sqlite3,sys; c=sqlite3.connect(\"/opt/videocraft/var/remote/control.db\"); print(c.execute(sys.stdin.read()).fetchall())"'
ssh ZZZ.Video 'git -C /root/projects/videocraft rev-parse main origin/main; grep "^VC_IMAGE_TAG=" /etc/videocraft/compose.env'
```

Expected: A0 输出 `[(2,)]`；A7 三个值均为 `f3a6fbd6c5557af42733d20fb923480512d16e4a`。据此判定「未达判定条件（试点名单不足 3 人）」。

- [ ] **Step 2: GREEN — 写入冻结基线**

在 `.scratch/videocraft-pilot-expansion/progress.md` 追加 `## Go / No-Go 判定基线` 小节，逐字写入：

- 试点名单：colin `23b4d947d7694dfead5ff52adab2019f`、lianlian `8e1db973d4ce492480a8d243e3101f70`；新增用户在 `user add` 时追加。
- 试点起始时间：`2026-12-06T00:00:00Z`；审计秒 `1796515200`、任务毫秒 `1796515200000`。
- A3 审计排除清单：`211/212/213/214/215/217`，记为 A3 验收介入。
- 名单不足 3 人时输出「未达判定条件（试点名单不足 3 人）」。

- [ ] **Step 3: 验证术语与基线**

Run: `grep -c "试点名单" GLOSSARY.md; grep -c "试点起始时间" GLOSSARY.md; grep -c "^## Go / No-Go 判定基线" .scratch/videocraft-pilot-expansion/progress.md`
Expected: 三个命令均输出 `>=1`。

- [ ] **Step 4: 验证 A0 / A7 断言**

重跑 Step 1 的两条只读命令。
Expected: A0 仍为 `[(2,)]`；A7 三处 SHA 仍为 `f3a6fbd6c5557af42733d20fb923480512d16e4a`（40 位 exact）。

- [ ] **Step 5: REFACTOR / COMMIT**

无代码可重构；`.scratch/` 不入库，且用户未授权提交，本任务不执行 git commit。

---

### Task 2: 产出并执行 A8 可执行断言

**Files:**
- Modify: `.scratch/videocraft-pilot-a8-calibration/progress.md`

**约束：遵循 ADR-0004**——版本断言按 ADR-0004 用 40 位 SHA exact；本票不新增 ADR、不改部署。

**Interfaces:**
- Consumes: Task 1 的 `## Go / No-Go 判定基线` 小节（名单 ID、时间窗数值、排除清单）。
- Produces: 台账中 A8-1 / A8-2 / A8-3 三条命令的逐字记录、当前输出与判定文本。

- [ ] **Step 1: RED — 定位未记录断言**

Run: `grep -c "A8-1 命令自检" .scratch/videocraft-pilot-a8-calibration/progress.md`
Expected: `0`

- [ ] **Step 2: 运行 A8-1 / A8-2 / A8-3 命令并采集输出**

沿用 Task 1 的 `$OutputEncoding`，按 spec 原样执行三条命令：

```powershell
"select count(*) from (select owner_id from jobs where state='succeeded' and owner_id in ('23b4d947d7694dfead5ff52adab2019f','8e1db973d4ce492480a8d243e3101f70') group by owner_id having count(*)>=2);" | ssh ZZZ.Video 'python3 -c "import sqlite3,sys; c=sqlite3.connect(\"/opt/videocraft/var/remote/jobs.db\"); print(c.execute(sys.stdin.read()).fetchall())"'
"select round(100.0*sum(state='succeeded')/count(*),1) from jobs where owner_id in ('23b4d947d7694dfead5ff52adab2019f','8e1db973d4ce492480a8d243e3101f70') and created_at > 1796515200000;" | ssh ZZZ.Video 'python3 -c "import sqlite3,sys; c=sqlite3.connect(\"/opt/videocraft/var/remote/jobs.db\"); print(c.execute(sys.stdin.read()).fetchall())"'
"select target, count(*) from audit_events where action in ('user.disable','user.reset_password') and created_at > 1796515200 and target in ('23b4d947d7694dfead5ff52adab2019f','8e1db973d4ce492480a8d243e3101f70') and id not in (211,212,213,214,215,217) group by target;" | ssh ZZZ.Video 'python3 -c "import sqlite3,sys; c=sqlite3.connect(\"/opt/videocraft/var/remote/control.db\"); print(c.execute(sys.stdin.read()).fetchall())"'
```

Expected: 依次为 `[(0,)]`、`[(None,)]`、`[]`；任一命令报 `sqlite3: command not found` 或 SQL 引号错误即视为 RED 未通过，回到 Global Constraints 的 stdin 形式。

- [ ] **Step 3: GREEN — 写入命令、输出与判定文本**

在 `.scratch/videocraft-pilot-a8-calibration/progress.md` 追加 `## A8-1 命令自检` 小节，逐字记录 Step 2 的三条命令与输出，并写明：

- A8-1 当前 `[(0,)]`，判定期望首元素 `>=3`。
- A8-2 当前 `[(None,)]` → 输出「未达判定条件（窗口内无试点任务）」，判定期望首元素 `>=90.0`。
- A8-3 当前 `[]`，判定期望每个 target 计数 `<=1`。
- 整体判定：A0 或 A8-2 样本未齐时为「未达判定条件」，不是 No-Go。

- [ ] **Step 4: 验证断言落账**

Run: `grep -c "A8-1 命令自检" .scratch/videocraft-pilot-a8-calibration/progress.md; grep -c "1796515200000" .scratch/videocraft-pilot-a8-calibration/progress.md; grep -c "211,212,213,214,215,217" .scratch/videocraft-pilot-a8-calibration/progress.md`
Expected: 三个命令均输出 `>=1`。

- [ ] **Step 5: REFACTOR / COMMIT**

无代码可重构；`.scratch/` 不入库，且用户未授权提交，本任务不执行 git commit。
