# 工作环境

- 当前 Windows 目录 `D:\yecll\Documents\LocalCode\VideoCraft` 是视频剪辑的客户端（Windows 侧）工作目录。
- SSH 别名 `ZZZ.Video` 指向主机 `debian12chong`。已通过 SSH 确认以下目录均存在：
  - `/opt/videocraft/` 是服务端测试环境。
  - `/root/projects/videocraft/` 是服务端开发环境。
- 在远端执行操作时，按上述路径区分测试与开发环境；不要混淆两者。
- 远程执行约定：PowerShell 里整条 `ssh` 命令用单引号包裹、内层 bash 双引号原样保留。写配置用 `printf` 追加，写完立即 `tail`/`grep` 验证（示例：`ssh ZZZ.Video 'printf "\n[caption]\ndevice = \"cuda\"\n" >> /opt/videocraft/videocraft.local.toml'`）；传脚本执行时先把脚本写成**本地临时文件**，用 `Get-Content -Raw -Encoding UTF8 '<本地.py>' | ssh ZZZ.Video 'python3 -'` 从 stdin 喂入，执行后删除临时文件——不要尝试 here-doc 或本地变量拼接。经 stdin 传口令 / 令牌前先执行 `$OutputEncoding=[Text.UTF8Encoding]::new($false)` 关掉 BOM；工具链坑位见 `docs/agents/agent-tooling-notes.md`。
- 远端 git push：两个 checkout 的 HTTPS remote 均无凭据。从本地 `gh auth token` 取 token，经 ssh stdin 读入远端变量后先 `tr -d "\r\n"` 去 CR，再用 `python3` 的 `urllib.parse.quote` 做 URL 编码（PowerShell 管道会带 CR、令牌含特殊字符时裸拼 URL 会报 `bad/illegal format`），用 `git -C <checkout> push "https://yecllsl:${enc}@github.com/yecllsl/videocraft-mcp.git" main` 推送，用完 `unset tok enc`（token 不落盘、不进 git config，回显先脱敏）；该方式不刷新 `origin/main`，随后以同一编码 token `git fetch ... main:refs/remotes/origin/main` 同步引用。测试 checkout 无 remote，只做本地提交。
- 三者职责：客户端工作目录只放配置、skills 与轻量记录，媒体和产物都在服务端 NAS；服务端开发环境用于实现与验证、无常驻服务；服务端测试环境是常驻 MCP / Worker、客户端默认连接的目标。下文及文档中的「开发环境 / 测试环境」均指这两个服务端环境。

### 环境现状（2026-12-13 核查，深模块收口发布后）

- **当前运行基线**：测试 checkout / 七容器镜像 tag / `/etc/videocraft/compose.env` 的 `VC_IMAGE_TAG` 同为 `193b53bc9a5109c2cecb286edcfd8875ad849746`（深模块收口 `bb56b24` → 服务端 ADR 改编号与审片 scope 说明 `d397b55` → 验收脚本逐个确认 `193b53b`）。2026-12-13 live 核对：`tools/list` 14 工具、`videocraft_selfcheck` 返回 `version=193b53b…`、`ok`/`core_ok`/`all_ok` 全 true、`deployment=container`、`asr.status=configured`、`subtitle_namespace=test`。`8781c50…` / `69c81aa…` / `d03c308a…` 镜像保留可回滚。
- **web skill 灰度**：`/opt/videocraft/multiuser.local.toml` 仍为 `[policy] web_skills_enabled = true`（备份 `multiuser.local.toml.20261212-webskill`）。生效面：仅 `videocraft-edit` / `videocraft-cut-decision` 两个 skill allow，未知 skill 仍 deny，安全地板（plugin/shell/read deny）不变；开关关闭或缺省 = false 即回到无 skill 状态。宿主 `var/remote/opencode/system/` 下已部署两 skill 的 `SKILL.md` 与 `instructions/editing-mcp-capability-matrix.md`（属主 videocraft，644/755）；**改契约正文后必须重下发该 instructions 副本**，否则 Web 容器读到的是旧契约。
- **回滚**：`sed -i 's/^VC_IMAGE_TAG=.*/VC_IMAGE_TAG=8781c50e82941dd77d6ba434e6bdff30d6c7ae12/' /etc/videocraft/compose.env && systemctl restart videocraft-compose`（发布前基线 `8781c50…`；`multiuser.local.toml` 无需改动，`web_skills_enabled` 在上一版即已开启）。旧镜像保留、jobs.db 无破坏性 schema 变更（`edit_confirmations` 纯加法）；审片链接的 `scope` 是纯加法字段，回滚后新链接退回全局可写、旧链接仍可读写。涉及宿主级改动先报告用户并等确认，不直接执行。
- **入口与职责**：浏览器 `http://192.168.88.4:8080`（web，未认证 302 `/login`）、gateway `:8081`、supervisor `:8082`、MCP `:8000`；客户端 `opencode.json` / `.mcp.json` 仍只连测试环境 HTTP。服务端开发环境无常驻服务。
- **存储与写边界**：raw 只读、projects/output 可写，三处 NAS 自 2026-11-21 起为 systemd `.mount` 常驻（fstab 原件 `/root/deploy-backups/fstab-20261121-131141`）；写边界由 `[storage].namespace` 的 `dev` / `test` 区分。容器化 encode 池不挂 `projects`，烧录 `srt_uri` 必须落 `output` 根；容器模式 `asr.detail` 由 asr 池推导。契约唯一事实源见 `docs/agents/editing-mcp-capability-matrix.md`（现为 14 工具契约，含 #14 `confirm_edit_plan` 与 jobs.db 同事务确认语义、审片链接 `scope`），决策见 ADR-0004 / 0007 / 0008 / 0009；服务端仓自 2026-12-13 起用自己的 `S-0001…S-0003` 编号，本仓 `0001–0009` 不受影响。
- **历史节点**：11-05 环境对齐、11-07 ASR、11-09 智能剪辑、11-12 第 11 工具、`11-21` 四容器、11-27 烧录 hotfix、11-29 / 12-01 形态定案、11-30 审片页与基线、12-02 七容器、12-04 复核、12-05 C 线收敛与 A 线 G1/G2/G5，不再逐条展开；证据按主题见 `.scratch/videocraft-workflow/progress.md`、`.scratch/videocraft-smart-cut/progress.md`、`.scratch/videocraft-isolation/progress.md`、`.scratch/videocraft-browser-review/progress.md`、`.scratch/videocraft-multiuser-web-access/progress.md`、`.scratch/videocraft-acceptance-calibration/progress.md`、`.scratch/videocraft-user-delete/progress.md`、`.scratch/videocraft-next-iteration/progress.md`、`.scratch/videocraft-pilot-expansion/progress.md`。

## 开发流程

通用流程规则：`~/.agents/rules/development-workflow.md`（跨项目、不入库）。双方法论（Matt 规划 / Superpowers 执行）的阶段划分、字段映射核对表、G1–G6 门禁与阶段间禁止事项均以该文件为准；规划 / 新功能任务先读它再选路。用户显式指令 > 该文件；下列项目参数与它组合生效。

本项目参数：

- **初始化**：已用 `setup-matt-pocock-skills` 完成——issue tracker 为 local markdown（`.scratch/`）、triage 五标签用默认、领域文档 single-context（`GLOSSARY.md` + `docs/adr/`）；约定见下方 `## Agent skills` 各节与 `docs/agents/issue-tracker.md`、`docs/agents/triage-labels.md`、`docs/agents/domain.md`，无需重跑。
- **不使用 `@fission-ai/openspec`**：explore → propose → apply 由通用流程阶段一~三覆盖；系统现状事实源为 `GLOSSARY.md` + `docs/adr/` + `docs/agents/editing-mcp-capability-matrix.md`。阶段一 spec / ticket 落 `.scratch/<主题>/`（本地语义见 `docs/agents/issue-tracker.md`）。
- **发布与验收（G6）**：版本策略按 ADR-0004——镜像 tag = 合入 commit 完整 40 位 SHA，回滚即重指上一个 SHA tag；验收为 `selfcheck` 的 `version` 断言（tag 与目标 SHA 一致）+ 一次 live preflight。
- **配置变更两档**：`videocraft.local.toml` 等服务端配置——一般配置记 `progress.md`（改前/改后值 + 验证输出），重启服务 + `selfcheck` 通过即完成；触及工具契约的配置（如 preview 限额与 `PREVIEW_TOO_LARGE` 语义）须同步更新唯一事实源 `docs/agents/editing-mcp-capability-matrix.md`。
- **执行工作区**：SDD 产物落在执行所在的 working tree（通常为服务端开发 checkout），客户端 `.scratch/` 只留门禁结论与证据摘要。
- **工具链坑**：SDD 脚本 CRLF、只读 subagent、worktree 位置与清理，见 `docs/agents/agent-tooling-notes.md`（触发：G3–G5 或远程传密钥）。
- **生产环境专项**：`docs/四机GPU部署手册-v2.md` 是未来四机方案草案（rootless podman / CDI），与当前 docker compose 运行基线不同；semver / changelog / 灰度发布仍待该方案真正落地后再以 ADR + 本段补入，当前不预写。

## Agent skills

### 智能剪辑流程

- 判读与删除清单（ASR 候选、空镜入出点、字幕校订表）：`.agents/skills/videocraft-cut-decision/SKILL.md`（`/videocraft-cut-decision`）。
- 连接、预检、编排提交、验收、记录清理：`.agents/skills/videocraft-edit/SKILL.md`（`/videocraft-edit`）。
- 工具契约唯一事实源：`docs/agents/editing-mcp-capability-matrix.md`（参数、URI 约束、错误码只在此维护，两个 skill 都引用它）。
- 开新项目：先确定唯一项目名，按契约模板提交首段 `transcribe_candidate` 作为预检验收点；项目目录由服务端发布逻辑自动创建，不需要也不存在「创建项目目录」的 MCP 接口。

### 工作项跟踪 / Issue tracker

工作项使用 `.scratch/` 下的本地 Markdown 文件管理，不进 Git；GitHub 远程只是代码/文档的分发渠道，不是 tracker，外部 PR 也不是 triage 请求面。技能说「publish / fetch 工单」时按 `docs/agents/issue-tracker.md` 的本地语义执行。

### 分类标签 / Triage labels

使用 `needs-triage`、`needs-info`、`ready-for-agent`、`ready-for-human` 和 `wontfix`（五个状态角色，字符串即默认值）。「apply label」在本地 Markdown 下指改写工作项的 `- **标签：**` 行或 `progress.md` 列表项，不调用 `gh`。说明见 `docs/agents/triage-labels.md`。

### 领域文档 / Domain docs

单一领域上下文：术语表是根目录 `GLOSSARY.md`（等价 `CONTEXT.md`），历史决定在 `docs/adr/`；没有 `CONTEXT-MAP.md` 的多上下文结构。约定见 `docs/agents/domain.md`。

### 插件分发

面向其他 WorkBuddy 用户的发布要求见 `docs/agents/plugin-distribution.md`，适用范围由 `docs/adr/0001-auth-architecture.md` 定案：面向不支持 `oauth: false` 的规范客户端 / 多用户发布，须先完成该清单第 1 节的服务端 OAuth 授权服务器，否则一律无法完成授权；OpenCode V2 插件一期走静态 Bearer 直连，不以此为前置。一期安装 / 更新以 `plugin/videocraft/README.md` 为准，清单中的桥接脚本与向导属于历史快照。
