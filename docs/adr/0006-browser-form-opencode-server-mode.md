# ADR-0006：浏览器形态以 OpenCode V2 服务端模式先行，LibreChat 留待多用户需求证实

- **日期：** 2026-11-28
- **状态：** 已接受（用户 2026-11-28 指令「依据开发工作流规范，开发本功能」批准 Phase 1 spike 执行；R4 / R1 两个人决策点见「后果」）；**多用户 rootless 容器最终定案已被 ADR-0008 取代**
- **关联：** ADR-0001（认证一期静态 Bearer 语义不变）；ADR-0005（MCP 唯一 HTTP 入口不变）；ADR-0004（测试环境 compose 四容器拓扑不变，本 ADR 不新增容器）；`.scratch/web-harness-research/findings.md`（候选调研，2026-11-28，一手来源逐条标注）与 `product-plan.md`（spec）。spec 的 G1 签核通过前，涉及本 ADR 决策的改动须先回本 ADR，不得只改 spec。ADR-0008（多用户网页访问架构）。

## 背景

客户端 harness（OpenCode V2）本地运行，经远程 HTTP MCP（测试环境 :8000，静态 Bearer）连接 VideoCraft。已实证的摩擦：终端聊天窗口承载视频 review（看片、帧预览、字幕校订表）体验委屈；面向非技术用户无可行路径。机会：浏览器是视频 review 更自然的介质；harness 贴近服务端可消掉连接层摩擦。

要验证的唯一变量是「浏览器形态有没有人要」。候选自托管 web agent harness 调研（findings.md）结论：LibreChat（多用户/权限/审计最强）、Open WebUI（部署最省）、OpenHands（真 harness 但代码执行沙箱与「只要 MCP 工具」错配）均满足硬性筛选，但接入都意味着新增一套多容器部署与运维面；同时核证发现 OpenCode V2 自身具备服务端模式（`opencode serve` / `service`，`type: "remote"` + `oauth: false` 原生匹配静态 Bearer，token 走 env），且插件、skills、MCP 配置、流程指令全部可原样复用。

## 决策

**两步走，第一步用 OpenCode V2 服务端模式做验证型 MVP：**

1. 测试环境宿主部署常驻 `opencode serve`（systemd 单元，`--hostname 0.0.0.0 --port 4096`，`OPENCODE_SERVER_PASSWORD` 必须设置），workspace 用专用目录 `/opt/videocraft-webharness`（项目级 `.opencode/plugins/` + `opencode.json`），不共用、不改动宿主既有用户级配置的 LLM provider 段之外内容。
2. videocraft 插件以目录副本方式装入该 workspace（非 git-source：spike 不依赖 GitHub 网络，内容与客户端工作副本一致；更新走重新拷贝）。
3. MCP 连接经插件 `ctx.mcp.transform` 注册（`VIDEOCRAFT_MCP_URL=http://192.168.88.4:8000`，token 经 `EnvironmentFile=/etc/videocraft/remote.env` 注入进程环境，不新落任何含令牌的文件）。
4. **不推翻「folder as product」哲学**：plugin 形态保留，浏览器形态是增量渠道，不是替代。
5. **Phase 2 条件触发**：Phase 1 结论为 Go 且确认需要多用户时，才引入 LibreChat（compose api/client/MongoDB + `librechat.yaml` 六行 + Agent Builder 浓缩流程指令）。当前不预做。（2026-11-29 修订：多用户载体先定每用户多实例 opencode；同日最终定案改为每用户 rootless 容器，LibreChat 降为备选，见后果段「多用户路线最终定案」。）

## 被否方案

- **直接上 LibreChat（跳过 MVP）**：多用户、权限、审计恰是「需求证实之后」才需要的能力；在未验证「有没有人要」前引入整套平台部署与指令重写，是把验证成本放大一个量级。
- **自建 web harness**：UI + 会话管理 + 多用户认证 + GPU 调度 + 沙箱是 10 倍级 Scope，与最小验证目标矛盾。
- **OpenHands / Agent Canvas**：每会话一个可跑 shell 的沙箱 runtime 与「只要 MCP 工具调用」诉求错配，运维面扩大最严重（findings.md 专项评估）。
- **Open WebUI 作 MVP**：部署虽最省，但 MCP 连接仅管理员可配、agentic 深度依赖模型 tool-calling，且无法复用 plugin / skills / 流程指令——资产复用率低于 OpenCode 服务端模式。

## 后果

- **R1 安全边界变化（须显式确认）**：OpenCode 是编码 agent（可执行 shell、改文件）；`0.0.0.0:4096` + 共享密码意味着「持密码者 ≈ 服务器 shell」。内部团队 MVP 可接受，但任何公网暴露前必须重新评估并回到本 ADR。
- **R4 LLM key 归属（T2 前必须定）**：plugin 形态下用户用自己的订阅；服务端 harness 用服务端 key。**2026-11-29 用户定案：免费模型优先**——先使用 OpenCode V2 内置 `opencode` provider 的 Free 模型，免费额度用尽才回退自配 provider；spike 全程用免费模型（`deepseek-v4.1-flash-free` / `hy4-flash-free`）跑通全流程。宿主人级配置的 vvzzs 两把 key 已于 2026-11-29 轮换到 `console.vvzzs.com` 并恢复可用（`{file:...}` 引 key 文件），作为回退档（workspace 默认模型 `vvzzs-quality/gpt-6.1-sol`）。BYO 或计费改造留待 Phase 3。
- **ops 经验（2026-11-29）**：worker 容器无 RestartPolicy；宿主 NVIDIA 驱动重建后容器内 NVML 会失效（`CUDA_ERROR_NO_DEVICE`，ASR 侧静默降级 CPU 不易察觉），须 `docker restart` encode/asr worker 容器恢复 GPU 可见性。
- **R2 / R3 已知短板**：MCP 静态 Bearer 全局一把、VideoCraft 侧无法按浏览器用户区分身份；单一共享密码、会话共享，无 per-user 隔离。均为内部 MVP 可接受、产品化不够的天花板，Phase 2 / Phase 3 处理。
- 测试环境新增一个宿主级 systemd 单元（非容器），与 compose 四容器相互独立；回滚 = `systemctl disable --now` 该单元并删除 `/opt/videocraft-webharness`，不触及 MCP / Worker 常驻服务。
- **Phase 1 结论（2026-11-29）：Go，Phase 2 暂缓。** 浏览器形态经免费模型跑通 transcribe → assemble → burn 全流程（job c132297e20f6 / 40e8499b677c / e5edc5db4174，全部 test 命名空间），登录 / 11 工具 / 长任务轮询通过；UX 判「部分可忍受」。Phase 2（LibreChat）触发条件不变：需求证实且确认需要多用户。spike 服务（`videocraft-webharness.service`）保留供团队试用（2026-12-05 已退役并归档，见 `AGENTS.md`），回滚方式见上。遗留补验项见 `.scratch/web-harness-research/06-decision-review.md`。
- 遗留未核实（findings.md §5）：Web UI 对 tool call / 长任务轮询的展示完整度、并发会话下共享实例行为——正是本 spike 验收标准 4–5 的测量对象。
- **多用户路线对比 spike（2026-11-29 启动）**：用户提出「每用户独立空间」诉求后，新增 HarnessRouter CE 候选与每用户微VM 评估（`.scratch/web-harness-research/findings.md` §7）；对比 spike（同目录 `multiuser-spike-plan.md`，tickets 07–10）实测 HarnessRouter CE，结论将修订本 ADR Phase 2 路线（决策 5「引入 LibreChat」措辞）。spike 期间 Phase 1 服务与既有决策不变；路线定案先回本 ADR 再实施。
- **多用户路线定案（2026-11-29，D3 签核；已被下方最终定案取代）**：「每用户独立空间」= **每用户多实例 opencode 服务端 harness**（纯多进程实现：独立端口 / 口令 / `XDG_DATA_HOME` / workspace；**OS 用户为可选加固**（uid 级防越权），非必选——防误档纯配置即可，两实例 smoke 会话互不可见实证）。LibreChat 从 Phase 2 默认降为**备选**（仅当需要账号体系 / OIDC）；HarnessRouter CE 实测全流程通过（transcribe→assemble→burn，job `ff13e5293db9`/`c6ac61218446`/`8ec97020efe2`），但插件须 Agent Plugins 重打包、UHP turn 约 8 步截断、burn 前 SRT 搬运无工具面，列为第二备选（spike 容器保留 `127.0.0.1:3100` 供试用，2026-12-05 已删除，卷归档不完整但无生产数据；原回滚 = `docker rm -f harnessrouter-ce` + 删卷）；微VM 按 D1=内部同事不启用。**包裹层按规模升级：进程（内部 2–5 人）→ rootless 容器（数十人，免宿主账号、内核级边界）→ 微VM / 多租户应用层（互联网；届时 R1 红线须先重评）**。证据：`.scratch/web-harness-research/07`–`09`。
- **多用户路线最终定案（2026-11-29，用户同日后续指令；取代上一条 D3 主选档）**：「每用户独立空间」= **每用户一个 rootless 容器实例**（一用户一 harness 实例 / 工作区 / 凭据，免宿主账号、内核级边界），目标规模 **数十人**。LibreChat 仍为备选（账号体系 / OIDC），HarnessRouter CE 第二备选，微VM 不启用；上一条的多进程档只作内部小规模即时过渡，不再是规划基线。ADR-0004 否决的 rootless podman 针对 **GPU worker 层**（NVIDIA 集成与 CIFS userns 摩擦），harness 层无 GPU、且字幕写入已由 ADR-0007 收敛到服务端 `output` 根，该否决不直接适用于本层。**任何公网 / 互联网暴露前必须重评本 ADR（R1 安全边界）、ADR-0001 与 ADR-0004**；实施票开工前按 ADR-0007 复核审片链接鉴权。
