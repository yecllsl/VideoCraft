# 工作环境

- 当前 Windows 目录 `D:\yecll\Documents\LocalCode\VideoCraft` 是视频剪辑的客户端（Windows 侧）工作目录。
- SSH 别名 `ZZZ.Video` 指向主机 `debian12chong`。已通过 SSH 确认以下目录均存在：
  - `/opt/videocraft/` 是服务端测试环境。
  - `/root/projects/videocraft/` 是服务端开发环境。
- 在远端执行操作时，按上述路径区分测试与开发环境；不要混淆两者。
- 远程执行约定：PowerShell 里整条 `ssh` 命令用单引号包裹、内层 bash 双引号原样保留。写配置用 `printf` 追加，写完立即 `tail`/`grep` 验证（示例：`ssh ZZZ.Video 'printf "\n[caption]\ndevice = \"cuda\"\n" >> /opt/videocraft/videocraft.local.toml'`）；传脚本执行时先把脚本写成**本地临时文件**，用 `Get-Content -Raw -Encoding UTF8 '<本地.py>' | ssh ZZZ.Video 'python3 -'` 从 stdin 喂入，执行后删除临时文件——不要尝试 here-doc 或本地变量拼接。
- 远端 git push：两个 checkout 的 HTTPS remote 均无凭据。从本地 `gh auth token` 取 token，经 ssh stdin 读入远端变量后先 `tr -d "\r\n"` 去 CR，再用 `python3` 的 `urllib.parse.quote` 做 URL 编码（PowerShell 管道会带 CR、令牌含特殊字符时裸拼 URL 会报 `bad/illegal format`），用 `git -C <checkout> push "https://yecllsl:${enc}@github.com/yecllsl/videocraft-mcp.git" main` 推送，用完 `unset tok enc`（token 不落盘、不进 git config，回显先脱敏）；该方式不刷新 `origin/main`，随后以同一编码 token `git fetch ... main:refs/remotes/origin/main` 同步引用。测试 checkout 无 remote，只做本地提交。
- 三者职责：客户端工作目录只放配置、skills 与轻量记录，媒体和产物都在服务端 NAS；服务端开发环境用于实现与验证、无常驻服务；服务端测试环境是常驻 MCP / Worker、客户端默认连接的目标。下文及文档中的「开发环境 / 测试环境」均指这两个服务端环境。

### 环境现状（2026-11-05 核查与对齐）

- 服务端开发、测试两个 checkout 均停在 `0f3b440`（默认帧率 60 fps），工作区干净；2026-11-05 已把测试环境 git 历史快进对齐，服务未重启。MCP / Worker 常驻服务的运行目录是 `/opt/videocraft`。
- 服务端开发环境不设常驻服务；客户端项目根的 `opencode.json` / `.mcp.json` 只连接服务端测试环境的 HTTP 服务。
- 服务端两环境共用三处 NAS 挂载（raw 只读，projects/output 可写）；写边界由 `[storage].namespace` 的 `dev` / `test` 区分。**2026-11-21 起改为 systemd `.mount` 常驻挂载**（fstab 三行去掉 automount；原件备份 `/root/deploy-backups/fstab-20261121-131141`），测试环境两个服务的 `*.service.d/automount.conf` drop-in 已同步改为 `Requires/After=*.mount`。
- 核查与对齐记录见 `.scratch/videocraft-workflow/progress.md` 的「2026-11-05 开发环境现状核查」及后一节。
- 2026-11-07：ASR 候选转写（`transcribe_candidate`）已实现、开发环境真实推理通过，并部署到测试环境完成 live 验收（12/12 preflight + 转写/冲突/取消）。两个 checkout 仍含未提交改动；测试环境 `videocraft.local.toml` 的 `[preview]` 调整为 1 MiB/帧、6 MiB/总。详见 `.scratch/videocraft-workflow/progress.md` 的「2026-11-07 ASR 候选转写部署与验收」。
- 2026-11-09：智能剪辑契约增量已部署并 live 验收——`transcribe_candidate` 的 `job.result` 含 `words` / `last_word_end`，`submit_assemble` 的 shot 支持 `audio_start`（同源取段时与 `start` 同值）。详见 `.scratch/videocraft-smart-cut/progress.md` 与 `docs/agents/editing-mcp-capability-matrix.md`；任何写操作前先核实两个 checkout 当前状态。
- 2026-11-12 核查：`burn_subtitles`（第 11 个远程工具）两端均已提交且工作区干净——开发 `11ece3d`（已与 `origin/main` 同步）、测试 `2288bca`（无 remote）；两端这 7 个改动文件内容逐字节一致，HEAD 不同是既有历史分叉，不强行对齐。测试环境常驻服务未重启。认证架构定案见 `docs/adr/0001-auth-architecture.md`。
- 2026-11-21 容器化形态已就绪（ADR-0004）：单镜像 tag = 构建 checkout 的完整 40 位 HEAD SHA（selfcheck `version`）；compose 四容器——mcp（无 GPU、不挂模型）+ encode ×2 + asr ×1（常驻模型），`var/remote/` 由宿主 bind 承载任务库与产物，NAS 按池最小挂载、常驻 `.mount`。G5（2026-11-21）通过后测试环境已切到 compose 四容器（8000 由容器 MCP 监听），旧 systemd 双单元 disabled；dev `main` 与 `origin/main` 均为 `fb55a06…`。隔离实现的 worktree 与 feature 分支已在合并后删除，逐任务 G4/live 证据迁至 `.scratch/videocraft-isolation/sdd/`；容器化 selfcheck 的 `pools` / `deployment` 纯加法字段与 `asr.status` 口径见能力矩阵，决策见 `docs/adr/0004-containerized-worker-pool-isolation.md`。

- 2026-11-27 客户端插件 Hotfix：`videocraft-edit` skill 明确烧录 `srt_uri` 必须落 `output` 根——容器化 encode 池不挂 `projects`，直接用 `projects` 的 SRT 会在 `starting` 阶段报 `NAS_UNAVAILABLE: root 'projects' not mounted or inaccessible`（测试环境两个 burn 任务实证）。改动同步到插件模板与发布门禁（新增 `burn-srt-guard.test.js`，并收敛模板与副本既有的容器化字段漂移），服务端契约 / 工具 / 错误码不变；插件用户须执行 `opencode plugin update` 才生效。详见 `.scratch/videocraft-burn-srt-hotfix/progress.md`。
- 2026-11-29 浏览器形态多用户路线最终定案（ADR-0006 后果段）：「每用户独立空间」= 每用户一个 rootless 容器实例（一用户一 harness / 工作区 / 凭据，免宿主账号、内核级边界），目标数十人；同日 D3 曾签核的多进程档降为内部小规模过渡，LibreChat / HarnessRouter CE 仍为备选。**该 rootless 定案已于 2026-12-01 被 ADR-0008 取代**（改为每用户 OpenCode 容器 + Web 控制面，进程非 root、只读根，rootless 降为后续加固选项），2026-12-02 已发布。ADR-0004 否决的 rootless podman 只针对 GPU worker 层（NVIDIA 集成与 CIFS userns 摩擦），harness 层无 GPU、字幕写入已由 ADR-0007 收敛到服务端 `output` 根，不适用该否决；公网 / 互联网暴露前须重评 ADR-0001/0004/0006。试验状态资产：Phase 1 `videocraft-webharness.service`（:4096）与 HarnessRouter CE spike 容器 `harnessrouter-ce`（仅 127.0.0.1:3100，SSH 隧道 13100→3100，回滚=`docker rm -f` + 删卷）当日保留供试用，**已于 2026-12-05 退役（见 12-05 条）**。spike 证据 `.scratch/web-harness-research/07–10`。
- 2026-11-30 审片页发布（ADR-0007，G5/G6 通过）：服务端 dev main `9ffe54a71b4924a13f64a02e06a15f18e58915a1`，测试环境 compose 四容器与镜像 tag 同为该 SHA，`selfcheck.version` 三方一致；远程工具面 12 个（新增 `create_review_link`），MCP 服务同端口增审片入口（`/review`、`/review/media`、`/review/text`、`/review/srt`，限时签名链接、不依赖令牌）；审片页人工端到端通过（看片拖动、改 cue 文本、保存字幕修订、用修订烧录、抽帧核对改后文本）；服务端 harness 插件副本 14/14 文件一致（同日补同步契约矩阵 `site_url` 回退说明，备份 `/root/deploy-backups/webharness-matrix-20261130.bak`，服务 active、未重启）。无音轨素材转写改为 `TRANSCRIBE_FAILED` 且 detail 含 `no audio track`（错误码不变）。详见 `.scratch/videocraft-browser-review/progress.md` 与 `.scratch/videocraft-asr-no-audio/progress.md`。ADR-0006 / GLOSSARY / 台账当日回写为 rootless 容器（数十人），该结论随后被 ADR-0008 取代（2026-12-01 定案、12-02 发布；ADR-0007 的签名密钥与多用户语义同批更新）；实施票开工前按 ADR-0007 复核审片链接鉴权。
- 2026-11-30 基线收口：dev / test checkout 均 `9ffe54a71b4924a13f64a02e06a15f18e58915a1`，live `tools/list`=12、`selfcheck.version` 一致、`deployment=container`、`asr.status=configured`；`/review/media` 无签名 403。dev checkout 未跟踪旧 plan `docs/superpowers/plans/2026-11-30-browser-review-asr-no-audio.md` 决定保留作证据（该 plan 与其设计 spec 已于 2026-12-04 随 `docs/superpowers/` 一并入库）。服务端 dev `origin/main` 仍停 `590762a…`：同日按约定经 stdin 令牌补推失败（宿主 DNS `Could not resolve host: github.com`；裸拼 URL 还曾报 `bad/illegal format`，已在上方推送约定补去 CR + URL 编码），待网络恢复重试，令牌未落盘且回显已脱敏。
- 2026-12-02 多用户网页访问发布（ADR-0008，G5/G6 通过）：dev `main` / `origin/main` / 测试 checkout / 7 个容器镜像 tag / `selfcheck.version` 同为 `45d7f8a732e031af9b57927169b609eeac9acacc`；测试环境由四容器扩为七容器（mcp、encode×2、asr、gateway :8081、supervisor :8082、web :8080），浏览器入口 `http://192.168.88.4:8080`，审片页由控制面同源代理；试点账号 colin / lianlian。12 工具签名、URI 形状、错误码与 worker 执行契约不变，新增的是认证、项目/任务归属、公平队列与审片代理（见能力矩阵「多用户访问」节）。
- 2026-12-04 基线复核：上述四处 SHA 仍一致；live `tools/list`=12、`selfcheck` `all_ok=true` / `deployment=container` / asr 池 `model_ready=true`；未认证侧 mcp / gateway / supervisor 全 401、web `/` 302、`/review/media` 与 `POST /review/srt` 403。两处口径缺陷已于 2026-12-05 修复（见下条）。详见 `.scratch/videocraft-multiuser-web-access/progress.md`。
- 2026-12-05 验收口径修复与运维收敛（C 线）：**运行基线** = 测试 checkout / 七容器镜像 tag / `selfcheck.version` 同为 `ca5f0ecb905cfa85c0bbee425476311a097adf87`；dev `main` 与 `origin/main` 已到 `d2a4eff`（`3591fec` 文档 + `d2a4eff` 新增 `user delete`），均未部署，下次发布自然对齐。`--check-versions` 改为镜像 tag 对全部 `vc-opencode-*` 断言、`opencode --version` 只对运行中容器 exec，无运行容器时对部署镜像 `docker run --rm --network none` 直跑——零用户容器下 A14 五项全 PASS（此前必 FAIL）；容器模式 `selfcheck.capabilities.asr.detail` 改由 asr 池推导，不再透传宿主缓存（能力矩阵 Deployment口径 已同步）。新增 `videocraft ops backup|restore` CLI 并跑通首份备份（`var/backups/20261205T051111Z`）。退役 ADR-0006 试验资产：`videocraft-webharness`（:4096）停止并移除单元、workspace 归档 `/root/deploy-backups/webharness-20261205.tgz`；`harnessrouter-ce` 容器与卷删除，卷归档**不完整**（`harnessrouter-ce-20261205.tgz.partial`，tar 中断；该卷为试验工作区，无生产数据）。清理 18 份已禁用验收账号的数据目录（归档 `disabled-user-data-20261205-131536.tgz`）；新增 `user delete`（`--yes`；有项目时须 `--reassign-projects-to`；级联会话/令牌/模型配置，审计保留）并用它删除 26 个验收账号——13 个项目转交 `admin`，级联 35 个会话 / 56 个令牌 / 23 份模型配置；控制库现有账号只剩 `admin` / `colin` / `lianlian`；`jobs.owner_id` 为空的 223 条历史任务按 ADR-0008 迁移口径回填为 `admin`。回滚：镜像重指 `45d7f8a…` 并 `systemctl restart videocraft-compose`；webharness 单元与 workspace 可从备份恢复。

## 开发流程

通用流程规则：`~/.agents/rules/development-workflow.md`（跨项目、不入库）。双方法论（Matt 规划 / Superpowers 执行）的阶段划分、字段映射核对表、G1–G6 门禁与阶段间禁止事项均以该文件为准；规划 / 新功能任务先读它再选路。用户显式指令 > 该文件；下列项目参数与它组合生效。

本项目参数：

- **初始化**：已用 `setup-matt-pocock-skills` 完成——issue tracker 为 local markdown（`.scratch/`）、triage 五标签用默认、领域文档 single-context（`GLOSSARY.md` + `docs/adr/`）；约定见下方 `## Agent skills` 各节与 `docs/agents/issue-tracker.md`、`docs/agents/triage-labels.md`、`docs/agents/domain.md`，无需重跑。
- **不使用 `@fission-ai/openspec`**：explore → propose → apply 由通用流程阶段一~三覆盖；系统现状事实源为 `GLOSSARY.md` + `docs/adr/` + `docs/agents/editing-mcp-capability-matrix.md`。阶段一 spec / ticket 落 `.scratch/<主题>/`（本地语义见 `docs/agents/issue-tracker.md`）。
- **发布与验收（G6）**：版本策略按 ADR-0004——镜像 tag = 合入 commit 完整 40 位 SHA，回滚即重指上一个 SHA tag；验收为 `selfcheck` 的 `version` 断言（tag 与目标 SHA 一致）+ 一次 live preflight。
- **配置变更两档**：`videocraft.local.toml` 等服务端配置——一般配置记 `progress.md`（改前/改后值 + 验证输出），重启服务 + `selfcheck` 通过即完成；触及工具契约的配置（如 preview 限额与 `PREVIEW_TOO_LARGE` 语义）须同步更新唯一事实源 `docs/agents/editing-mcp-capability-matrix.md`。
- **执行工作区**：SDD 产物落在执行所在的 working tree（通常为服务端开发 checkout），客户端 `.scratch/` 只留门禁结论与证据摘要。
- **生产环境专项**：四机 semver / changelog / 灰度发布策略待 `docs/四机GPU部署手册-v2.md` 落地时以 ADR + 本段扩充补入，当前不预写。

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

面向其他 WorkBuddy 用户的发布要求见 `docs/agents/plugin-distribution.md`，适用范围由 `docs/adr/0001-auth-architecture.md` 定案：面向不支持 `oauth: false` 的规范客户端 / 多用户发布，须先完成该清单第 1 节的服务端 OAuth 授权服务器，否则一律无法完成授权；OpenCode V2 插件一期走静态 Bearer 直连，不以此为前置。

