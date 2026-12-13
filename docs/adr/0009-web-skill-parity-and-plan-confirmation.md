# ADR-0009：Web 容器白名单加载 VideoCraft skills 并增加服务端方案确认门禁

- 日期：2026-12-11
- 状态：已接受（用户 2026-12-11 签核 `01-web-skill-parity-design.md`，G1 通过）
- 关联：ADR-0006（浏览器形态）、ADR-0008（多用户安全地板，本 ADR 修订其「无 skill」口径）、ADR-0001（OAuth 范围不变）、`docs/agents/editing-mcp-capability-matrix.md`（工具契约唯一事实源）、`.scratch/videocraft-web-skill-parity/01-web-skill-parity-design.md`（设计正文）

## 背景

Web 形态（ADR-0008）把每用户 OpenCode 容器的 `skill.use` / `plugin.use` 全拒，流程知识只能靠教程文本和模型自由发挥。lianlian 用户 4 个会话的日志给出实证：21 次 `submit_assemble` 中 13 次 `INVALID_STORYBOARD`（`version`/`schema_version`/`width`/`video_uri`/`end`/`subtitles`/`srt` 逐个试，且跨会话重犯）；`strict_subtitles` / `create_review_link` / `burn_subtitles` 各 0 次；用户要求「添加空镜和字幕，输出审片」最终只交付无字幕版；唯一审批是盲试窗口里的 `decision=always`，此后 assemble 静默放行。用户诉求是**Web 与客户端剪辑体感一致**，不是工具清单一致。

## 决策

1. **不放宽容器安全地板**：shell / 文件读写 / 浏览器 / 搜索 / subagent / execute / 用户插件 / 宿主挂载 / 公网出口继续 deny（ADR-0008 决策 9 不变）。skill 是管理员预装的**只读文本**，不是用户插件、不是代码执行。
2. **同一流程基线、三种渲染目标**：`.agents/skills/*.SKILL.md` 仍是唯一事实源；客户端继续由插件 `ctx.skill.transform` 注入；Web 用 OpenCode v2.4.3 原生 `skills` / `instructions` 配置字段 + 只读挂载加载渲染后的两个 skill 与契约文档。源 SKILL.md 用 `<!-- web-omit -->` 标记块剥离客户端专属段落；BASELINE 改两段式，闸门段/红线段跨端逐字锁定。
3. **只放行两个 skill ID**：`skill.use: * → deny` 保留在前，其后 append `videocraft-edit` / `videocraft-cut-decision` allow；用 `[policy] web_skills_enabled`（默认 false）灰度，关闭即回到「无 skill」状态。
4. **服务端方案确认门禁**：新增第 14 个工具 `confirm_edit_plan(project, storyboard, note?)`（传结构化 storyboard，摘要由服务端算——Web 无 shell/execute，agent 不能自己算 SHA-256）；新增错误码 `CONFIRMATION_REQUIRED`；`submit_assemble` 入队前校验绑定 storyboard canonical digest 的确认记录，校验与消费同事务、消费点为成功入队；`submit_assemble` 由 `ask` 改 `allow`，`confirm_edit_plan` 进 `ASK_TOOLS`；控制面把审批 `always` 全局降级为 `once`。
5. **契约兜底**：storyboard 合法字段与 `list_directory` 的 `limit≤25` 写进工具 `description`，正文仍只在能力矩阵；plugin 副本逐字同步（A15）。
6. **既有工具不回归**：当时基线 13 个工具的签名、URI 形状、错误码与 worker 契约不变；本 ADR 在当时 13 个工具基线上纯加法新增第 14 个工具（`confirm_edit_plan`），新增后 14 个工具 + 1 错误码。当前事实：当前工具面 14 个。

## 被否方案

- **向 Web 容器开放 plugin / shell**：拿到体感的代价是把不可信 Agent 变成服务器执行面（ADR-0006 R1），且解决不了 schema 盲试；与 ADR-0008 决策 9 正面冲突。
- **新建 Web 专属剪辑工作台 UI**：体感可做得更好，但等于新建前端，与 folder-as-product 冲突，工作量最大，且不能阻止两端指令漂移。
- **只更新教程 / 用户培训**：日志显示同类错误跨会话重复，文本培训挡不住参数盲试。

## 后果

- ADR-0008 的「无插件」继续成立；「无 skill」口径修订为「仅两个 VideoCraft skill 只读白名单、管理员预装、策略显式放行」，其设计 spec 里「skills = 仅 VideoCraft、skill ID 白名单」的原始意图终于落地。
- 能力矩阵新增第 14 工具与 `CONFIRMATION_REQUIRED`；`plugin/videocraft/docs/` 只读副本同步；release-gate 从整文件哈希改为两段式校验。
- Web 审批卡对 `confirm_edit_plan` / `burn_subtitles` 不再提供永久放行；用户确认对象是删除清单（客户端现状一致），storyboard 作为执行产物由服务端摘要（镜头数 / 总时长 / 项目名）展示并绑定 digest。
- 灰度开关默认关闭，发布后需显式开启；回滚一级关开关、二级撤 allow/挂载，不触碰当时基线 13 个工具（新增确认工具后为 14 个）与 worker 池拓扑。
- 新增 `control.db` 表为纯加法，无破坏性 schema 变更；容器隔离、项目/任务归属、每用户 token 与公平队列仍是真正安全边界，`ask` 仍不是抗篡改门禁。（2026-12-13 更正：确认表最终落在 `jobs.db` 的 `edit_confirmations`，与入队同事务；`control.db` 只保留账号与项目归属。）

## 复核触发条件

需要放行第三个 skill、Web 容器需要任何文件/执行能力、方案确认被绕过或 `always` 绕过控制面、任何公网/第三方客户端接入（届时并重评 ADR-0001/0004/0006/0007/0008）。
