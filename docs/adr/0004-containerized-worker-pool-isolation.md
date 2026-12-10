# ADR-0004：容器化执行层与 worker 池化，取代 ADR-0002 部署形态

- **日期：** 2026-11-20
- **状态：** 已接受（用户 2026-11-20 选定方案 A）
- **2026-12-01 补充：** ADR-0008 新增的 Web 控制面、模型网关、容器监督器和每用户 OpenCode 容器属于 harness/控制面，不改变本 ADR 的 encode/asr GPU worker 池拓扑与调度边界。
- **取代：** ADR-0002 的「维持原生 systemd 部署形态」结论；其「测试环境启用 CUDA 字幕」增量已落地，继续有效
- **关联：** ADR-0001（认证一期语义不变）；`.scratch/videocraft-isolation/`（spec + tickets，本地 tracker 语义）。spec 的 G1 签核通过前，涉及本 ADR 决策的改动须先回本 ADR，不得只改 spec。

## 背景

两个新目标（2026-11-20 用户确认）：(1) 客户端提交的任务（将来甚至包括提交的代码）须在隔离环境中执行——客户端触达面与任务执行面分离；(2) 并行利用单块 RTX 3060 执行多路编解码 / ASR / 数据可视化。ADR-0002 写明的复核触发条件（代码保护 / 多机横向扩展）被击穿；另有两台带 2060 / 3060 的 Linux 将来作为 worker 节点加入调度，部署形态必须让「加机器」是增量而非重写。

## 决策

**部署形态切换为容器化执行层：docker + nvidia-container-toolkit。MCP 与按能力划分的 worker 池均为容器**（encode 池领 `assemble` / `burn_subtitles`，asr 池领 `transcribe_candidate` / `strict_subtitles`），compose 管理，宿主 systemd 托管持久 NAS 挂载。队列多 worker 化：jobs 行记录归属 `worker_id`、领取按 kind 列表路由（asr 池内交互任务优先于批量）、恢复按归属清理、单实例 flock 退化为每 worker_id 一把。`strict_subtitles` 迁出 MCP 进程改为队列任务（同步等待契约不变）。多机接缝：队列访问收敛于 JobStore 接口，远期由 MCP 宿主暴露带认证的 worker HTTP ingress 扩展节点；不引入 Redis / 消息代理 / 独立调度器。

## 被否方案

- **B. systemd 原生加固**（拆 UID + `ProtectSystem` / `PrivateTmp` / `NoNewPrivileges`）：零新依赖、diff 最小，但隔离边界止于 kernel + UID，挡不住目标 1 的「提交代码」延伸，届时整层重做。
- **C. 微 VM（Kata / Firecracker）**：3060 无 SR-IOV，GPU 直通只能独占，与并行目标直接冲突；单机运维负担不成比例。
- **rootless podman 替代 docker**：隔离增量在本轮威胁模型下不抵 CIFS userns 映射摩擦与 NVIDIA 集成成熟度差；未来 worker 节点复制以 docker 为准。

## 后果

- 依赖新增：docker、nvidia-container-toolkit（用户 2026-11-20 放行，不再把「宿主未装容器运行时」当约束）；宿主三根 NAS 挂载由 `x-systemd.automount` 按需挂载改为开机常驻挂载（容器 bind mount 的兼容前提；fstab 持久化机制经用户 2026-11-04 批准，记录于 `.scratch/videocraft-workflow/progress.md`（Task 1/2），本次仅移除 automount 选项，不改挂载来源机制）。
- selfcheck 增加纯加法 `pools` 明细、`all_ok`（= `core_ok`）、`deployment` 字段，顶层 `worker.alive` 保留（客户端预检 grep 不破）。G2 评审 B3 处置（用户 2026-11-20 冻结路线 B）：**隔离边界不变**——MCP 容器仍无 GPU 设备与模型目录可见性（A7 不变，不注入 NVIDIA utility、不给 mcp 挂 `.runtime/models`）；容器化模式下 `core_ok` 与 `capabilities.asr.status` 改由 asr 池心跳的 per-worker `model_ready` 推导，兼容模式（宿主 systemd）行为完全不变。工具签名 / 超时 / 错误码 / 字段类型与枚举不变；推导口径按部署形态切换是本 ADR 的显式后果。
- ADR-0002 的「零仓库代码改动」结论随之失效；其 CUDA 字幕增量的 live 证据继续有效。
- 已知天花板（ponytail）：容器隔离等级为 namespace + seccomp——参数驱动的 ffmpeg / whisper 任务够用，执行任意提交代码须升级每任务一次性容器（见复核条件）。
- **2026-12-10 强化（hotfix，非新决策）**：encode 池只挂 `raw`(ro) + `output`(rw)、不挂 `projects` 的隔离边界保持不变。此前 MCP 提交边界用自身容器（挂三根）的 resolver 校验 `srt_uri`，`nas://projects/...` 的烧录 SRT 因此被接受并在 worker 确定性失败（`NAS_UNAVAILABLE`，空跑 3 次重试）。现按 `pools` 判定部署形态：容器模式下 `projects` SRT 在提交边界即被 `INVALID_URI` 拒绝（detail 指向 output 根与审片修订 `-revN.srt`），不入队；宿主兼容模式语义不变。错误码集合、工具签名、挂载集合均不变。

## 复核触发条件

- 要执行客户端提交的任意代码 → 升级为每任务一次性容器（job-per-container）。
- 远端 2060 / 3060 节点实际接入 → 复核 worker ingress 形态与节点认证。
- 出现多租户 / 不可信客户端 → 复核 ADR-0001（OAuth）与本隔离等级。
