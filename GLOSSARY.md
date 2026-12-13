# VideoCraft 领域术语表

单一领域上下文：Windows 客户端工作目录 + 服务端 NAS 剪辑链路 + OpenCode V2 插件分发。只收录本项目特有概念，不收录通用编程概念。术语由 2026-11-12 `/grill-with-docs` 评审解析；「任务执行与隔离」节 2026-11-20 随 ADR-0004 增补（未经 grill-with-docs）；「HTTP 入口」2026-11-23 随 ADR-0005 增补；「访问形态」节 2026-11-28 随 ADR-0006 增补（未经 grill-with-docs）；「用户空间」2026-11-29 随多用户路线对比 spike 增补（未经 grill-with-docs）；「审片页」等四条 2026-11-30 随浏览器看片改字幕规划经 `/grill-with-docs` 解析；「多用户网页访问」节 2026-12-01 随 ADR-0008 增补（未经 grill-with-docs）。2026-12-06 基线修订：退役 spike 术语改为历史口径，运行基线以 `AGENTS.md` 为准。约定见 `docs/agents/domain.md`。

## 环境与用户

**目标用户**:
一期插件的接收者：局域网内使用较新 OpenCode V2 的用户，能匿名 HTTPS 访问公开 GitHub 仓库，但机器不能假定可访问 npm registry。
_Avoid_: 局域网用户（范围含糊）、终端用户、codebuddy / WorkBuddy 用户（一期非目标）

**验收边界**:
一期验收在隔离临时目录内用「收敛后配置副本」运行；作者本机 `opencode.json` 与 `.agents/skills/` 不在验收阶段改动，只在批准实施后的切换步骤一次性收敛。
_Avoid_: 干净环境（无干净测试机）、临时移开（可逆动作，与永久收敛混淆）

## 服务端契约与发布

**HTTP 入口**:
服务端对外提供 MCP 工具面的唯一入口（Streamable HTTP，局域网 URL + Bearer 注入）；本地 stdio 入口与按 harness 分别注册的薄壳已移除（ADR-0005）。
_Avoid_: 本地 stdio、双模入口、按 harness 的注册薄壳、videocraft-development

**部署命名空间**:
由服务端 `[storage].namespace` 决定、并投影到 `nas://` URI 首段与 `capabilities.subtitle_namespace` 的部署期事实；一期测试环境固定 `test`，客户端不可配置。
_Avoid_: namespace 选项、命名空间配置、客户端可覆盖的 namespace

**契约上线**:
服务端契约变更在测试环境部署并通过 live 验收、且 `tools/list` 实际包含新工具的那一刻。它是插件发布的前置闸门。
_Avoid_: 服务端发版、契约变更（未区分代码 / 文档 / 副本三层）

**插件发布**:
客户端仓库 `yecllsl/VideoCraft` main 分支上插件目录的源码变更；git-source 插件在用户侧执行 `opencode plugin update` 后才更新本地已安装副本，作者 push 本身不改变用户机器上的插件。
_Avoid_: push 即可见、自动更新、同步发布、同批次原子发布

## 任务执行与隔离

**worker 池**:
按 kind 分组的常驻 worker 容器组（encode 池领 `assemble` / `burn_subtitles`，asr 池领 `transcribe_candidate` / `strict_subtitles`）；既是任务的执行隔离边界，也是并发单元，池大小配置化。
_Avoid_: worker 进程数（单实例 flock 时代的语义）、GPU 并行（池的直接目的是故障域与隔离，吞吐上限始终是显卡）

**worker_id**:
任务归属标识，领取时写入 jobs 行，= 节点 + 池；心跳、锁文件、孤儿恢复都以它为边界，跨池 / 跨容器 / 跨节点不误判。
_Avoid_: PID（跨容器 / 节点不唯一）、worker 名（不含节点信息）

**worker ingress**（远期，未建）:
MCP 宿主为远端 worker 节点暴露的带认证内部 HTTP 队列入口（ADR-0004 留缝）；队列访问始终收敛在 JobStore 接口后。
_Avoid_: 消息队列、Redis、独立调度器（ADR-0004 明确不引入）

**重试（retry）**:
同一任务因可重试失败在 worker 内再次执行，`job_id` 不变；只对错误码白名单中的暂态失败自动触发。
_Avoid_: 重排、重新提交、新建任务

**重排（requeue）**:
管理员把已失败任务复位后重新入队，`job_id` 不变；只经服务端管理员 CLI 发起，不新增 MCP 工具。
_Avoid_: 自动重试、重新提交、新建任务

**重新提交**:
agent 经既有提交工具新建任务，产生新的 `job_id`；不属于重试或重排。
_Avoid_: 重排、重试、复用 `job_id`

## 文档与分发

**契约编辑源**:
`docs/agents/editing-mcp-capability-matrix.md`，唯一可编辑的工具契约正文；`AGENTS.md` 与插件查阅别名都指向它。
_Avoid_: 唯一事实源（未区分编辑 / 副本 / 入口）、`videocraft-contract` reference（那是查阅别名）、按 harness 分别维护的契约副本

**随包副本**:
`plugin/videocraft/docs/editing-mcp-capability-matrix.md`，由契约编辑源生成的只读分发副本，发布前须与编辑源逐字一致。
_Avoid_: 移动、stub、第二份正文

**查阅别名**:
OpenCode 内由 `ctx.reference.transform` 注册的 `videocraft-contract`，提供按需 attach 的访问入口，必须带 `description`；不是事实源，也不进 MCP 预检。
_Avoid_: 单一事实源、reference 预检、自动注入的上下文

**用户安装块**:
随插件 README 分发的两段 PowerShell 命令：第 1 段由用户本人执行，掩码录入令牌并把 MCP / SMB / 令牌写入用户级环境变量；第 2 段可交给 agent，把用户级变量读入当前进程、执行 git-source `plugin add` 并重启 OpenCode 服务。用户不需要懂 git-source 语法或环境变量名，也不改 `opencode.json`。
_Avoid_: 安装向导、首次运行向导、远程脚本拉取执行（一期不做）

**插件钩子映射**:
OpenCode v2.2.7 运行时实证：插件定义为 `export default { id, setup }`，`setup(ctx)` 用 `ctx.mcp.transform`（`draft.set(name, config)`）、`ctx.skill.transform`（`draft.add(info)`）、`ctx.reference.transform`（`draft.add(别名, source)`）注册三类能力；宿主自动发现 `.opencode/plugins/` 下的文件与含 `index.js` 的目录（官方文档口径，2026-11-28 复核；v2.2.7 实证笔记曾记 `.opencode/plugin/`，以官方文档为准）。
_Avoid_: `config.transform`、`options.transform`（上一轮原型笔记的误记；`ctx.config` 不存在、`ctx.options.transform` 不存在）

## 访问形态

**浏览器形态**:
harness 运行在服务端、客户端仅需浏览器的访问形态；与既有「客户端 harness + plugin」形态并存，是增量渠道而非替代（ADR-0006）。一期 spike 载体为服务端 harness；多用户载体现为**每用户一个 OpenCode 容器 + 统一 Web 控制面**（ADR-0008，2026-12-02 已发布），进程非 root、只读根、无 shell/插件/NAS/GPU/socket；ADR-0006 早先的 rootless 定案已被取代，rootless / 微VM 只作后续加固选项。
_Avoid_: Web 版、网页版（未区分 spike 载体与最终产品形态）、替代客户端形态

**服务端 harness**（已退役的 spike 实体）:
2026-11-29 至 2026-12-05 曾存在于测试环境宿主的 `opencode serve` 实例（systemd 单元 `videocraft-webharness`，`0.0.0.0:4096`，共享 `OPENCODE_SERVER_PASSWORD`，workspace `/opt/videocraft-webharness`）；曾持密码者 ≈ 服务器 shell（ADR-0006 R1）。单元与 workspace 已退役归档，现网入口只有 Web 控制面 + 每用户 OpenCode 容器（ADR-0008）。
_Avoid_: 把 `4096` / 共享密码当现网入口、OpenCode 服务（易与 `opencode service` 子命令混淆）、常驻服务（范围过大，MCP / Worker 也是）

**harness 两步走**:
先 OpenCode V2 服务端模式验证「浏览器形态有没有人要」，结论为 Go 且确认需要多用户时才引入多用户载体（ADR-0006 决策 5）。Phase 1 于 2026-11-29 判 Go 后，2026-12-01 的 ADR-0008 直接给出多用户载体并已于 12-02 发布：每用户 OpenCode 容器 + Web 控制面 + 模型网关 + 容器监督器；LibreChat / HarnessRouter CE 降为备选，微VM 不启用。该两步走已走完，不再以「Phase 2 未触发」为由限制多用户改造（互联网暴露前仍须重评 ADR-0001/0004/0006/0007/0008）。
_Avoid_: 渐进式迁移、最终形态、直接上 LibreChat、纯多进程档（已被取代）

**用户空间**:
单个用户独占的 harness 会话、工作区与凭据集合，与其他用户互不可见、互不干扰；现实现为每用户一个 OpenCode 容器（独立数据目录 `/data`、独立 MCP 令牌与模型配置，ADR-0008），边界由容器隔离 + 项目/任务归属共同构成。候选档位仍是每用户 rootless 容器、会话级 OS 用户隔离（HarnessRouter CE）、账号体系（LibreChat）或微VM 包裹，作为后续加固选项；互联网暴露前须重评。
_Avoid_: 多用户（未区分账号体系与实例隔离两种实现）、独立空间（无归属语境）、沙箱（与安全边界混淆）、纯多进程档（已被取代）

**审片页**:
浏览器形态下供人看片并校订字幕的页面，与 harness 对话并列的 review 介质；只看片与改字幕，不具备剪辑能力，也不替代客户端形态的本地看片。
_Avoid_: Web 剪辑器、时间轴编辑器（无剪辑能力）、网页版

**审片链接**:
由 agent 为单个项目签发、带过期时间的入口凭据；持链接者在有效期内按 signed payload 的 `scope` 访问：`read`（看片、读字幕）或 `write`（另允许保存 `-revN` 修订）。`create_review_link` 当前签发 `write`，2026-12-13 之前签发的旧链接按 `read` 验签。它不是 MCP 令牌，也不授予工具调用能力；`scope` 不是 `create_review_link` 的公开工具入参。
_Avoid_: 分享链接（无凭据语义）、登录、会话、公开工具的 scope 入参

**审片入口**:
MCP 服务上、工具面之外专供审片页使用的受限访问面：凭审片链接放行，`read` 链接只能读所签的那一个视频与字幕，`write` 链接另可保存所签项目的字幕修订（`-revN`），不是通用文件服务。
_Avoid_: 文件服务、静态站、下载接口、HTTP 入口（那是 MCP 工具面的入口）

**字幕修订**:
审片页每次保存产出的一个新字幕文件，不覆盖既有字幕；烧录以某一个修订为输入，修订须经用户确认才算定稿。
_Avoid_: 覆盖保存、自动定稿、字幕版本（与部署版本混淆）

**烧录 SRT 根**:
容器化部署下 `burn_subtitles` 唯一可接受的 SRT 位置 = 所签项目 `output` 根的 `.srt`（审片页保存的 `-revN.srt` 修订即落在此）；`projects` 根的候选稿在提交边界即被 `INVALID_URI` 拒绝、不入队。宿主兼容模式保留旧语义。
_Avoid_: 把 `projects` 根的 ASR 候选稿直接交给 `burn_subtitles`、靠 worker 失败后再搬文件

## 多用户网页访问

**Web 控制面**:
服务端提供给浏览器用户的对内入口，负责本地账号登录、模型配置、按用户代理 OpenCode Web UI、同 origin 代理审片页和审计；不挂 NAS，不持有 Docker socket，不是 MCP 工具面（ADR-0008）。
_Avoid_: 网页版、管理后台、MCP 入口

**容器监督器**:
唯一持有 Docker socket 的宿主助手，按管理员批准的模板为 user_id 创建、启停和回收 OpenCode 容器；只接受受控生命周期请求，不接受任意容器规格（ADR-0008）。
_Avoid_: 容器编排平台、Docker API、调度器

**模型网关**:
OpenCode 与用户上游模型之间的内部服务，负责加密密钥、公网 HTTPS/SSRF 校验和 OpenAI 兼容协议转发；一期只做 Chat Completions 或 Responses 的同协议透传（ADR-0008）。
_Avoid_: 模型代理、LLM 网关、协议翻译层

**项目归属**:
`(namespace, project)` 到单个 owner_user_id 的授权关系；所有用户共享 `test` namespace，`projects` / `output` 按项目私有，项目名全局唯一（ADR-0008）。
_Avoid_: 每用户 namespace、项目 ACL、租户

**用户 MCP 令牌**:
由服务端为单个用户签发、只注入该用户 OpenCode 容器的静态 Bearer 凭据；数据库只存哈希，不是浏览器 Cookie，也不是 OAuth access token（ADR-0008）。
_Avoid_: 共享令牌、会话令牌、API key

**能力策略**:
管理员维护、由控制面编译为 OpenCode 系统级硬策略和 MCP 工具权限的配置；用户不能覆盖，普通 profile 不能突破无 shell、无插件、无宿主挂载的安全地板（ADR-0008）。
_Avoid_: 权限提示词、用户配置、软限制

**Web skill 白名单**:
多用户 OpenCode 容器内唯一允许加载的两个只读流程 skill（`videocraft-edit` / `videocraft-cut-decision`），由管理员预装并经 OpenCode 原生 `skills` 配置字段加载，不是用户插件、不是代码执行；`plugin.use` 与 `shell` 仍 deny（ADR-0009）。
_Avoid_: 用户插件、通用 skill 市场、可写 `/data` 里的 skill

**方案确认门禁**:
`submit_assemble` 入队前由服务端强制校验的、绑定 storyboard canonical digest 的用户确认，由 `confirm_edit_plan(project, storyboard, note?)` 写入；摘要由服务端计算（Web 容器无 shell/execute）。用户确认对象是删除清单，storyboard 是执行产物；校验与消费同事务，消费点为成功入队（ADR-0009）。
_Avoid_: OpenCode 的 ask 卡、审批 `always`、事后补写确认

**公平队列**:
在现有 JobStore 上按 owner 轮转的 GPU 任务调度规则；默认每用户最多 1 个活跃任务，上限、队列长度和优先级可配置（ADR-0008）。
_Avoid_: GPU 并行、worker 池、优先级队列

**自助改密**:
登录用户凭旧密码在 Web 控制面修改本人密码的动作；成功后吊销该用户其它会话并写审计。属于 Web 控制面认证范围，不是 MCP 令牌生命周期，不触发 OAuth 前置（ADR-0001）。
_Avoid_: 找回密码、管理员代改（那是 `user reset-password`）、令牌轮换

**登录预热**:
登录成功后由 Web 控制面异步拉起该用户 OpenCode 容器的动作；失败不阻塞登录，已有运行容器则跳过。目的是消掉首次进对话的冷启动等待，不改变 30 分钟空闲回收（ADR-0008 增补）。
_Avoid_: 常驻容器、预分配（不是提前占资源）、容器池

**配额徽标**:
工作区页头显示「活跃任务 / 上限」的只读状态，数据来自 `/api/jobs` 的 `limits`（ADR-0008 增补）；不是独立用量页面，也不改 MCP 工具。
_Avoid_: 用量面板、账单、配额管理台

**产物配额**:
按用户汇总、全局封顶的 `projects` / `output` 字节占用上限；超限只告警并要求管理员 CLI 清理，不阻塞写入，与任务活跃数的「配额徽标」是两套口径（B 线阶段一）。
_Avoid_: 配额徽标、任务配额、项目级独立上限

**试点名单**:
Go / No-Go 判定中参与统计的试点用户集合，由管理员在 `user add` 时逐一登记；排除 `admin`、历史验收账号与一次性诊断账号。名单人数不足判定阈值时输出「未达判定条件」，不等于 No-Go。
_Avoid_: 非 admin 账号全集、用户名模式猜测、把诊断账号算进试点

**试点起始时间**:
Go / No-Go 时间窗的统一起点，2026-12-06T00:00:00Z；成功率的毫秒窗口与管理介入的秒窗口都从该时刻起算。与立票日、部署日区分。
_Avoid_: 立票日、部署日、审片链接签发时间

## 安全与模板

**令牌驻留面**:
令牌以字面值存在的载体集合（环境变量 / 进程内 config 对象 / 文件 / 命令行 / 日志）。一期目标是不扩大该集合，而不是「插件不写日志」。
_Avoid_: 令牌不进日志（把泄露当成插件可单方控制的动作）

**可变字段白名单**:
模板中允许精确替换的 3 个 token：`{{SERVER_URL}}`、`{{TOKEN_ENV}}`、`{{SMB_HOST}}`；白名单外的 `{{…}}` 视为构建错误。
_Avoid_: 全局字符串替换、模板化（未指明替换方式）

**不可变流程基线**:
两个 skill 的审批闸门与红线段落，模板化时逐字锁定、发布前比对，任一字节变化即阻塞发布。
_Avoid_: 原样保留（只是结果描述）、人工 review、流程内容（混含可改与不可改两类）
