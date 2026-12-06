# 四机 GPU 部署手册 v2（worker 零强隔离运行时）

> 4 台 Linux 宿主机：2×RTX 2060（6GB / Turing / sm_75）、2×RTX 3060（12GB / Ampere / sm_86），CPU 与内存各不相同。自研剪辑 MCP server 经单机 HTTP 入口把算力暴露给 Windows AI harness；worker 为编解码、ASR、OCR、数据可视化；headless 批处理为主、偶尔审片。
>
> 本手册是**部署方案**。先在 3060-A 完整跑通，再复制到另外三台。
>
> **状态（2026-12-06）：** 本手册是未来四机方案草案，不是当前运行基线；当前测试环境为 docker compose 七容器，ADR-0004 已否决 GPU worker 层用 rootless podman 替代 docker。落地前须以 ADR 重新裁决，不据此改现网。

---

## 1. 架构

```
Windows harness (opencode V2 等)
   │ Streamable HTTP · mTLS · 短期 Bearer token · 每请求 scope
   ▼
3060-A ── MCP Gateway（单机常驻入口）+ 队列/状态后端
   │
   ├── ★ 无 GPU 强沙箱解析层（唯一强隔离点，仅此一处）
   │     bubblewrap / runsc-plain / Kata 微VM，零 /dev/nvidia*
   │     原始素材 → 受限 manifest + 已校验工件（job_id + SHA-256）
   │
   ├──────────────┬──────────────┬──────────────┐
   ▼              ▼              ▼              ▼
3060-A        3060-B        2060-A        2060-B
12GB / 重AI   12GB / 重AI   6GB / 轻量AI  6GB / 编码·代理
+ Gateway      + 冷备网关    + 新格式解码  + 轻量模型
   └── 四台 worker：rootless 容器 + CDI 单卡 + 廉价护栏，无强隔离运行时 ──┘
```

- 入口单机常驻，3060-B 冷备网关共享同一套队列状态与签发密钥；GPU 不做热迁移。
- 四机共享存储（10GbE 起步），素材/工程在 NAS，本机 NVMe 放缓存与模型权重。
- 调度按 `capability_probe` 的实时余量，不按 GPU 数量；CPU/内存差异靠三维标签消解。

## 2. 四台 worker 是否要用沙箱 —— 明确结论

**不要用强隔离运行时。** 但「沙箱」这个词要先拆开：

| 层 | 判定 | 真实理由 |
|---|---|---|
| rootless 容器 + CDI 单卡 | **要，但不是因为安全** | 依赖/版本隔离、显存与并发预算、用完回收、四机一份镜像 |
| 廉价护栏（只读根、非 root、断网、默认 seccomp、`gpu=0`、资源限额） | **别省，但这不算沙箱** | 一份 profile 推全机、成本近零；解码器仍在碰不可信字节，FFmpeg / 模型库历史 CVE 面大 |
| 强隔离运行时（gVisor / Kata microVM / nvproxy） | **不必要** | 只在「不可信代码进入 worker 进程空间」时才有防守对象 |

### 为什么强隔离没有防守对象

按 split on trust 收敛后，worker 实际收到的是：`job_id + SHA-256 + 策略名`、已登记的结构化工件、固定镜像、服务端映射好的参数。agent 不拼 shell、不传任意路径或 URL。进程里跑的是**自研可信代码 + 固定版本第三方库**，没有不可信代码。

gVisor/Kata 解决的是「不可信代码别打宿主内核」，不是「不可信字节已被前置校验过」。把它们铺到四台 worker 上，防的是一个不存在的攻击者，却引入实打实的成本：

- nvproxy 是 NVIDIA 驱动 ioctl ABI 的专用代理层，绑死厂商、绑死驱动版本（严格匹配、GKE 滚动窗口会收缩）、消费级 GeForce 不在官方 qualified 卡列表、默认只给 `compute,utility`（NVENC/NVDEC 要显式加 `video` capability）。
- 驱动升级被 gVisor 版本窗口卡住；排错多一层「是驱动还是 sentry」的二分。

**撤掉之后这些耦合一起消失**，驱动升级只看 CUDA floor + 刷新 CDI spec，正好接上「nvproxy 不是通用方案」那条反馈。

### 两个实话

- **宿主机本身是可信根，不给 Linux 套沙箱**；隔离是给工作负载的。
- rootless 下 cgroup device BPF 常因缺 `CAP_BPF` 降级，实际把关靠的是「CDI 只注入 `nvidia.com/gpu=0` 这一份设备节点」+ 文件系统层。别把设备白名单当成独立防线，它和 CDI 是同一件事。
- 真正该花隔离预算的是**入口机的无 GPU 解析层**——那里才碰原始字节和 agent 工具调用。集中在一处，比四台铺开更省、更可审计。

### 每台机器的虚拟化判定（不变）

| 机器 | 卡 | hypervisor | 真 VM |
|---|---|---|---|
| 3060-A | 3060 12GB | **否**（但含唯一强隔离解析层） | 仅审片时临时 |
| 3060-B | 3060 12GB | **否** | 仅审片时临时 |
| 2060-A / 2060-B | 2060 6GB | **否** | 仅审片时临时 |

消费卡无官方 vGPU/SR-IOV 切分 → 一卡一 VM 会让四类 worker 无法共存；VFIO 需干净 IOMMU 组、重启解绑驱动 → 不能做日常调度。容器共享是唯一能让单卡同时服务多类任务的形态。**唯一真 VM 仍是偶尔审片的临时整卡直通**（`config/审片VM-VFIO.md`）。

## 3. 触发任一条，就把强沙箱加回来

1. agent 生成的任意代码会在 worker 里执行（不再是固定流水线）
2. 原始素材绕过解析层直接进 FFmpeg（ASS/SSA 字幕、moov 炸弹、恶意码流）
3. 多租户 / 不同客户任务共用一台机器
4. 对外提供算力服务，不再是自有工作室
5. 合规或审计明确要求内核级边界

**加回路径很轻**：OCI runtime 可插拔，只换一个参数，其余配置一行不动。

```bash
# 基线（本版默认）
podman run --rm --device nvidia.com/gpu=0 --read-only --cap-drop=ALL \
  --network=none --security-opt label=disable ... "$IMAGE"

# 需要用户态内核时：仅那台机装 gVisor，加 --runtime（不带 nvproxy）
podman --runtime=/usr/local/bin/runsc-plain run ... 

# 需要独立 guest 内核时（整卡独占高敏单任务）
podman --runtime=kata run ...     # 需 VFIO / IOMMU / guest kernel 带驱动
```

注意：`runsc-plain` 不带 nvproxy，**不需要**对齐 `list-supported-drivers`；如果要让 GPU 沙箱化才需要 nvproxy，那时再单独评估驱动窗口与 `--nvproxy-allowed-driver-capabilities=compute,utility,video`。

---

## 4. 版本基线：四机一份配置

| 项 | 四台统一 |
|---|---|
| 发行版 | Ubuntu 22.04 / 24.04 LTS server |
| 驱动 | **R580 + `nvidia-open`**（开源内核模块） |
| 分支锁定 | `nvidia-driver-pinning-580` + `apt-mark hold` |
| 禁用 | `nouveau` 黑名单；Secure Boot 关闭或 MOK 签名 |
| 容器注入 | CDI `nvidia.com/gpu=0`（单机单卡） |
| CUDA 镜像 | **统一 `12.6.x`**（重模型可单独 12.8.x） |
| PyTorch | cu126 / cu128 系，一个 tag 推全机 |
| worker 隔离 | **rootless + 廉价护栏；无 gVisor / Kata / nvproxy** |
| 解析层隔离 | **仅入口机**：bubblewrap 默认，runsc-plain / Kata 可选 |

- NVIDIA 开源内核模块只支持 Turing+，2060/3060 都在范围内。
- 宿主机**只装驱动，绝不装 CUDA Toolkit**；CUDA 只在镜像里。CDI 让镜像不 pin 驱动，同一镜像可跨不同驱动分支节点跑，只要宿主驱动满足镜像 CUDA floor。
- R580 之后可升 590+；升级后必须 `systemctl restart nvidia-cdi-refresh.service` 重生成 CDI spec，否则容器里 GPU 会「消失」。
- **本版没有 gVisor 版本窗口约束**，升级前不用跑 `runsc nvproxy list-supported-drivers`。

---

## 5. 部署步骤

### 5.1 四机通用基线（`01-宿主基线.sh`）

- **BIOS**：Above 4G Decoding / Intel VT-d 或 AMD IOMMU = Enabled（为审片 VM 预留，批处理不用 VFIO）；SR-IOV = Enabled（若有）；PCIe ACS 保持默认；Secure Boot 关闭或备好 MOK。
- **内核参数**：只开 IOMMU，不绑定 vfio：`intel_iommu=on iommu=pt`（AMD 换 `amd_iommu=on`）。
- `nouveau` 黑名单；基础包 `podman / bubblewrap / apparmor-utils / chrony / skopeo / jq`（bubblewrap/AppArmor 四台都装无害，配置只在入口机落地）。
- 建 `mcp` 用户 + `loginctl enable-linger`（rootless systemd 必需）。
- 目录 `/srv/media/tenants/{input,output,proxy,quarantine,models}`、`/srv/mcp/{jobs,logs,audit,config}`，每 tenant 独立目录 + inode 配额。
- 共享存储挂 `/srv/media`（四机同一路径），10GbE 起步、MTU 9000；`chrony` 同步。
- 自动探测 CPU 型号、逻辑核数、NUMA、内存、GPU 写入 `/etc/mcp/node-hint.json`。

### 5.2 统一驱动（`02-驱动-统一.sh`）

```bash
sudo apt install -y nvidia-driver-pinning-580
sudo apt install -y nvidia-open
sudo systemctl enable --now nvidia-persistenced
sudo apt-mark hold $(dpkg-query -W -f='${Package}\n' | grep -E '^(nvidia|libnvidia|cuda-drivers)')
sudo reboot
```

验收：`modinfo nvidia | grep license` → MIT/GPL；`nvidia-smi` → 580.xx、compute_cap 7.5 / 8.6；`lsmod | grep nouveau` 为空。检测到 Pascal 会拒绝执行。

### 5.3 Container Toolkit + CDI（`03-容器工具链-CDI.sh`）

CDI 是厂商中立规范，也是镜像/驱动解耦的关键。安装 `nvidia-container-toolkit` → 禁用 legacy `oci-nvidia-hook.json`（与 CDI 冲突，且不设 `NVIDIA_VISIBLE_DEVICES`）→ 启用 `nvidia-cdi-refresh.path` 并触发一次 → 确保 `/var/run/cdi/nvidia.yaml` 对 rootless 用户可读 → 以 `mcp` 用户验证 `podman run --device nvidia.com/gpu=0 ... nvidia-smi`。

**生产里永远写 `nvidia.com/gpu=0`，不要 `=all`。**

### 5.4 能力探针（`05-能力探针.py`）—— 三维建模

输出 `/etc/mcp/node-capability.json`，调度器只认这份实测结果。v2 相对 v1：删掉 `nvproxy` 相关字段与硬门槛，改为 `sandbox_tier: baseline`，并声明 `requires_strong_isolation_if`（5 个触发条件，仅作文档提示，不影响 `accept_jobs`）。

| 维度 | 分档 | 影响 |
|---|---|---|
| 显存 `vram_class` | `6g` / `12g` | 可加载模型与精度、ASR 并发 |
| CPU `cpu_class` | `small`(<8) / `medium`(8–16) / `large`(>16) | OCR/解码并发（瓶颈在 CPU 预处理与图像 I/O） |
| 内存 `mem_class` | `small`(<16G) / `medium`(16–32G) / `large`(>32G) | 多实例常驻与帧缓存上限 |

派生：`max_ocr_concurrency`、`max_decode_concurrency`、`max_asr_concurrency`、`allowed_models`、`allowed_precisions`、`frame_cache_cap_mib`。探针失败 `accept_jobs=false`。

### 5.5 入口解析层强沙箱（`04-入口解析沙箱.sh`）—— ★ 唯一强隔离点

**只跑在 3060-A（入口机）**，四台 worker 不执行这个脚本。

三选一（按强度，默认 A）：

| 运行时 | 是 VM 吗 | 适用 |
|---|---|---|
| **bubblewrap**（默认） | 否 | 单次 `ffprobe` / MIME+magic 校验，`--unshare-all --cap-drop ALL --ro-bind / / --die-with-parent`，毫秒级 |
| `runsc-plain`（可选） | 否，用户态内核 | 高密度短任务；**仅入口机**装 gVisor，不带 nvproxy |
| Kata 微 VM（可选） | 是 | 高敏素材 / 第三方解析器镜像，独立 guest 内核 |

三者**都不注入 `/dev/nvidia*`**，因此完全绕开 VFIO/IOMMU/自编译 guest kernel；配套 `config/seccomp-解析容器.json`（deny-list）、`apparmor-解析容器.profile`、`bwrap-解析器.sh`。

解析层硬要求：ASS/SSA 字幕按脚本式输入处理（禁外部程序调用，只提纯文本+时间码）；MIME + magic bytes + ffprobe 三者交叉验证；限制 moov 深度、最大分析时长/包数/分辨率/轨数；完全断网、只读根、`--cap-drop ALL`、资源限额；失败件进 `quarantine` 保留哈希、**不自动重跑**；stderr 去敏后写审计。

> 若将来解析压力大，可把这一层独立到一台**不带 GPU 的小节点**——它本来就不需要 GPU，与四台 worker 完全解耦。

### 5.6 worker 容器（`config/quadlet-worker.container`）

四机复用的 rootless systemd Quadlet 模板。v2 明确：

- **用运行时默认 seccomp**，不挂自定义 deny-list（那份 `seccomp-解析容器.json` 是解析层专用，deny 了 `connect`/`socketpair`，会误杀 CUDA/FFmpeg 的本地 socket 调用）。
- 不挂 `apparmor=mcp-parser`（同样是解析层专用，路径规则不匹配 worker）。
- 保留：`User=10001`、`ReadOnly=true`、`DropCapability=ALL`、`Network=none`、`--device nvidia.com/gpu=0`、资源限额、`--security-opt label=disable`。
- `--pids-limit` / `--memory` / `<TENANT>` 按每台 `05` 探针结果逐机改，别四台照抄。

### 5.7 入口网关（`config/入口网关.md`）

**v2 的主安全边界在这里，不在 worker 运行时。** 3060-A 常驻 Gateway，3060-B 冷备；端口分层 `9443` 对外 / `127.0.0.1:9500` worker API / `127.0.0.1:6379` 队列。`job_id` 异步语义、每请求鉴权、scope 拆分、参数白名单、路径规范化、工件哈希、全量审计、人审展示实际参数——这些**与硬件、驱动、runtime 全无关**，才是能跟着 MCP server 长期演进的一层。

### 5.8 验收（`06-验收.sh`）

四机统一检查驱动/CDI/rootless/三维探针/目录；**不再检查 nvproxy 或 runsc**；入口机追加解析层专项：bubblewrap 可用、解析容器配置就位、解析容器内 `/dev/nvidia*` 不存在。

---

## 6. 四类 worker 的四机路由

| Worker | 默认落点 | 依据 |
|---|---|---|
| Whisper large-v3 FP16 / VLM Q8 / 复杂 CUDA 渲染 | **3060-A / B** | 12GB，唯一重型 AI 节点 |
| Whisper small/base / large-v3-turbo INT8 / large-v3 INT8 | **2060-A / B**（3060 空闲可接） | 6GB 单流可跑 |
| PaddleOCR / EasyOCR | 四台，按 `cpu_class`+`mem_class` 给并发 | 瓶颈在 CPU 预处理 |
| H.264/HEVC 编码、代理生成 | **优先 2060**，3060 空闲兜底 | 不占重型 AI 显存 |
| HEVC B 帧 / AV1 解码 | 四台均可（Turing+ 都支持） | — |
| AV1 编码 | CPU 低优先级池或拒绝 | 四卡均无硬编（需 40 系起） |
| 纯图表可视化 | 任意机 CPU | `gpu=false` |

调度评分见 `config/调度策略.yaml`：先按 `vram_class` 过滤能不能跑，再用「显存/CPU/内存余量」加权（0.5/0.25/0.25），平局优先小显存卡。v2 删掉了 `hard_filters` 里的 `nvproxy.driver_supported`。

FFmpeg 调用必须封装成 `transcode` 工具：agent 只给 `job_id`、素材 SHA-256、策略名；编码器、预设、分辨率、码率上限、像素格式、输出目录全在服务端映射，固定加 `-nostdin`。驱动层最大 NVENC 并发会话数不是产能，用 `nvidia-smi dmon -s uve` 从 1 路爬到拐点再写容量表。

---

## 7. 审片：默认不启用 VM

正常流程输出低码率代理 MP4 + 关键帧图集 + 时间线 JSON + 字幕，Windows 本地播放。确需交互调色时三选一：宿主机临时 Weston/Xorg + Sunshine（抢 NVENC）、生成代理（默认）、或挑一台 **2060** 临时绑 `vfio-pci` 起 libvirt/QEMU + OVMF 整卡直通 VM（`config/审片VM-VFIO.md`）。后者需重启解绑驱动、内存全预留，是变更窗口操作。串流与剪辑输出抢同一编码硬件，高峰期禁止启动。

---

## 8. 分阶段实施

| 阶段 | 做什么 | 完成标志 |
|---|---|---|
| 0 | 3060-A 单机：`01→02→03→05→06` 全跑通 | rootless 容器 `nvidia-smi` 通过，三维字段齐全 |
| 1 | 复制 `01/02/03/05/06` 到另外三台，逐台验收 | 四台 `accept_jobs=true` |
| 2 | **仅 3060-A** 跑 `04`（解析层强沙箱） | 不可信素材不能出网/越权写路径；解析容器无 GPU 设备 |
| 3 | 起 Gateway + 冷备，接每请求鉴权与审计 | 越权 scope 被拒、路径穿越被拒、审计字段齐全 |
| 4 | 按 `调度策略.yaml` 接队列，四类 worker 分批上线 | 每类有 P50/P95、显存峰值、CPU/内存占用 |
| 5 | 代理审片；审片 VM 仅作变更窗口预案 | 审片不占生产编码卡 |
| 6 | 季度检查驱动 / CUDA / PyTorch / Toolkit，灰度升级 | 升级后重生成 CDI spec + 重跑探针 |

一次只改变一个变量（不要同时升 CUDA 和 FFmpeg）。

---

## 9. 验收清单与排错

**验收关键项**：驱动 580.xx、开源模块、nouveau 未加载、计算能力 ≥7.5、CDI 含 `gpu=0`、rootless Podman 单卡注入、三维字段齐全、`accept_jobs=true`、worker Quadlet 未挂解析层 seccomp/AppArmor、入口解析层配置就位且无 GPU 设备节点。

| 现象 | 原因 | 处理 |
|---|---|---|
| `couldn't communicate with the driver` | 驱动未加载 / nouveau 抢先 / Secure Boot | 重启；查 `lsmod`、MOK |
| 容器里 GPU「消失」 | 驱动升级后 CDI spec 未刷新 / rootless 读不到 | `systemctl restart nvidia-cdi-refresh.service` |
| `CUDA driver version is insufficient` | 镜像 CUDA 主版本高于驱动支持 | 降镜像或升驱动 |
| `Driver/library version mismatch` | 升驱动未重启 | 重启 |
| worker 起不来，报 socket EPERM | 误挂了解析层 `seccomp-解析容器.json` | 改用运行时默认 seccomp；严格 deny-list 只给解析层 |
| OCR/解码并发上不去 | CPU/内存分档低 | 查 `derived.max_*_concurrency`，别硬加实例 |
| 2060 被派了 FP16 large-v3 | 未按 `vram_class` 过滤 | 检查 `needs.vram_min_mib` |
| 审片 VM 黑屏 | GPU UEFI ROM 不支持 OVMF / 未勾 All Functions | 换 SeaBIOS 或补 ROM；音频子设备一起直通 |
| 直通后宿主死机 | IOMMU 组含 SATA/USB 等关键设备 | 换 PCIe 插槽；禁止常态 `pcie_acs_override` |

> v1 常见的 `unsupported Nvidia driver version` 在 v2 **不再会出现**——worker 不跑 nvproxy；若将来按 §3 加回 GPU 沙箱，再按 gVisor 官方窗口对齐驱动版本。

---

## 10. 不推荐做法（v2 修订）

1. 四台平均分配 worker，忽略 6GB/12GB 与 CPU/内存差异。
2. 在容器里装 NVIDIA 驱动，或把宿主驱动目录全量 bind mount。
3. 给 worker 配 KVM/QEMU VM，或把 Kata + VFIO 当常态 GPU 运行时。
4. **把 gVisor / nvproxy / Kata 铺到四台 worker 当基线**（v1 的过度设计，本版已撤）。
5. **把解析层的严格 seccomp / AppArmor 套到 worker**（会误杀 CUDA/FFmpeg 的 socket 调用）。
6. 用 `--privileged`、挂载容器 socket、`--gpus all` / `nvidia.com/gpu=all` 处理不可信素材。
7. 原始素材绕过解析层直接进 GPU worker。
8. 依赖会话 ID / 首次握手 / 来源 IP 做长期授权；让 agent 拼完整 shell 命令。
9. 把工具描述、字幕、OCR 文本、网页抓取结果当作模型指令。
10. 批处理高峰期启动 Sunshine/Moonlight/OBS 串流。
11. 以「驱动允许 12 路」推导 12 路生产并发。
12. 一次同时升级 CUDA、FFmpeg、驱动、Toolkit。

---

## 11. 证据口径

- **厂商/项目文档**：NVIDIA 开源内核模块仅支持 Turing+（Kernel Modules 文档）；CDI 厂商中立、改善 rootless 兼容、驱动与镜像解耦（CNCF CDI 规范、NVIDIA Container Toolkit CDI 文档）；gVisor GPU Support（nvproxy 透传模型、三类驱动版本、GKE 滚动窗口、driver capabilities 默认仅 compute/utility、unsupported GPU 措辞、安全章节）；OCI Runtime Spec 可插拔（runc/crun/runsc/kata 经 RuntimeClass 切换）；Linux 内核 VFIO 文档（IOMMU/device agnostic）；Landlock / cgroup device whitelist。
- **工程实践**：split on trust / API remoting（不可信代码与 GPU 驱动分置边界两侧）；cgroup device BPF + OCI `linux.devices` 的厂商无关 GPU 注入路径；Kata + VFIO 的一卡一 VM 与冷插限制。
- **本方案判断**（需在你的硬件上实测）：四台 worker 撤掉强隔离运行时、强沙箱只留入口解析层；R580 统一锁定；三维分档阈值与派生并发公式；四类 worker 到四机的偏好顺序；§3 的 5 个「加回强沙箱」触发条件。
- 模型显存、编码吞吐、串流损耗、CPU/内存并发拐点均需在四台真机与自有素材上复测后写入容量模型。
