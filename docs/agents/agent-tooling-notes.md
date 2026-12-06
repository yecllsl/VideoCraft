# Agent 工具链笔记

本文件只收本机工具链的坑，不收流程门禁或领域术语。触发分支：远程传密钥、SDD 脚本、implementer 派发、worktree 清理。门禁仍以 `~/.agents/rules/development-workflow.md` 为准；术语仍以 `GLOSSARY.md` 为准。

## 远程传密钥先关 BOM

**触发**：PowerShell 经管道向 `ssh` 喂入口令、token 或任何密钥。

**规则**：管道前先执行 `$OutputEncoding=[Text.UTF8Encoding]::new($false)`。

**症状**：PowerShell 默认在首个字符串前写 UTF-8 BOM（`\uFEFF`）。CLI 用 `readline().rstrip("\r\n")` 不会去掉它，哈希多一个字符 → Web 登录 401；token 经 URL 编码变成 `%EF%BB%BFghp_…` → GitHub 报 `Invalid username or token`。

**完成判据**：设置后用已知值做一次哈希/鉴权对照（如 `PLAIN True / BOM False`），且回显中不得出现密钥字面值。

## SDD 脚本在 WSL bash 下失效

**触发**：执行 `subagent-driven-development` 的 `scripts/sdd-workspace`、`scripts/task-brief` 或 `scripts/review-package`。

**环境**：本机 `bash` 是 WSL（路径挂 `/mnt/...`），skill 脚本是 CRLF，会报 `set: pipefail: invalid option name`。

**处置**：手工等价创建 `.superpowers/sdd/<plan-basename>/`（含 `plan-path` 标记与自忽略 `.gitignore`）；brief / report / review diff 用固定文件名落到该目录，reviewer 直接读文件。

**完成判据**：`plan-path` 与 `.gitignore` 存在，brief / report / diff 三个路径可被独立 reviewer 读到。

## 只读 subagent 的 implementer 缺口

**触发**：G3 之后按 `subagent-driven-development` 派发 implementer。

**环境**：harness 仅提供只读 `code-explorer`（无写入、无终端），派发必然返回 `BLOCKED`。

**处置**：控制器按同一 brief 内联实现；reviewer 仍用独立只读 subagent 审前置快照 diff。把能力缺口作为 `Ruling:` 写入 SDD ledger，注明代价是失去独立 implementer 上下文。

**完成判据**：每个 Task 都有 `complete (commits none, review clean)` 行与独立 G4 评审结论。

## worktree 位置与清理

**触发**：用 `using-git-worktrees` 创建隔离工作区。

**项目约定**：用 `.superpowers/worktrees/<feature>`（已被根 `.gitignore` 的 `/.superpowers/` 覆盖），不改 `.gitignore`；只复制执行必需的未入库产物（spec / tickets / plan / 相关台账）进 worktree。

**代价**：该路径不在 `finishing-a-development-branch` 自动清理的 `.worktrees/` / `worktrees/` 范围内；合并后必须显式清理，且分支在 worktree 仍检出时无法删除。

**完成判据**：证据回写主工作区 → `git worktree remove <path>` → `git worktree prune` → `git branch -d <branch>`；主工作区已有全部产物副本，确认后再删除 worktree 内副本。
