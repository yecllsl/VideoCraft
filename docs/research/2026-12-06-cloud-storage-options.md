# 素材/产物存储接入网盘的可行性评估（首评百度网盘）

- **日期：** 2026-12-06
- **性质：** 桌面研究与现有实现核对，**不含部署、改码或真实账号实测**。结论用于决定「要不要做、先做哪一步」，不构成实现计划或安全验收。
- **基线：** 测试环境七容器形态（ADR-0004 / ADR-0008）、12 个远程 MCP 工具契约（`docs/agents/editing-mcp-capability-matrix.md`）、当前 NAS 挂载 `//192.168.100.58/videocraft-{raw,projects,output}`。
- **一手来源：** 百度网盘开放平台官方文档与协议、AWS S3 官方限额文档、rclone 官方 mount 文档；项目侧事实来自服务端开发 checkout `/root/projects/videocraft` 源码与本机实测。
- **链接会变化：** 文中每条官方结论都标注文档的「更新时间」，便于日后复核是否过期。

---

## 0. 结论摘要

1. **百度网盘不能作为主存储替换 NAS。** 障碍不是「能不能调通 API」，而是现有存储契约要求的是 **POSIX 语义**：原子 rename、硬链接、`O_EXCL`、inode 身份、目录 fsync、可随机 seek 的本地文件、Range 读取。百度网盘开放平台一个都不提供，且其上传路径被限制在 `/apps/{appname}`、单文件上限 4–20 GB、分片 ≤1024、不支持空文件上传。把这些拼成「像 NAS 一样」，只能在应用层重写发布协议，代价高于收益。

2. **百度网盘可以作为「导入源」和「冷备副本」，但有前置条件：** 需要企业开发者资质与上线审核（否则 10 次/小时、10 用户）、需要每个用户各自 OAuth 授权、需要接受未公开的第三方下载限速、且必须避开协议禁止的「多人共享账号/会员权益」。**用一个超级会员账号当多用户产品的后端存储，明确违反开放平台使用规范。**

3. **扩容诉求的正确解法不是网盘。** 本机实测显示 VideoCraft 自身占用很小（`raw` 18 GB、`output` 13 GB、`projects` 4 MB），15 TB 卷已用 94% 是**同卷其他数据**造成的。若目标是扩容，优先「加盘/换更大 NAS」或「S3 兼容对象存储（MinIO/OSS/COS）」，而不是消费级网盘。其他消费级网盘同样出局：阿里云盘单文件 5 GB、115 为 5/15 GiB、坚果云 500 MB，都装不下 10–50 GB 母版；夸克没有官方 API。**只有 S3 兼容在文档层面同时满足随机读、大文件与强一致可见。**

4. **若一定要接，最小切口是「任务级 stage-in / stage-out」，不是挂载、也不是新存储后端。** 保持 `nas://` 契约与三个本地根不变，只增加「从外部 URI 拉进 `raw`」和「把 `output` 推出去」两个动作。它对 12 个工具契约零改动，且不触碰容器隔离边界。接 S3 与接网盘在这一层是同构的，先做 stage 层可以同时服务两者。

5. **不要用 FUSE/WebDAV 挂载冒充 `raw`。** 容器全部 `read_only: true`、无 `/dev/fuse`、无额外 capability；rclone VFS 默认不支持符号链接，写入语义（`O_TRUNC`/`O_APPEND` 被忽略、写句柄不可 seek）与现有发布协议直接冲突。

---

## 1. 评估基线：现有存储契约到底依赖什么

这一节是全文的判据。任何「网盘方案」必须逐项回答下表，否则就是「能下载文件」而不是「能当存储」。

| # | 契约要求 | 代码位置 | 网盘 API 的现实 |
|---|---|---|---|
| 1 | URI 形状固定 `nas://<root>/<path>`，root ∈ {raw, output, projects}，`raw` 只读 | `videocraft_core/storage.py` `parse_uri` / `resolve_uri` | 网盘是「用户 + 路径 + fs_id」，没有 root 概念；只读靠授权范围而非挂载选项 |
| 2 | 写入前把目标解析成**真实本地路径**并做 `relative_to` 边界校验；不存在的目标要回溯到最近已存在父目录再校验 | `storage.py:145-195` | 网盘路径不是本地路径，`resolve(strict=True)` 无法成立 |
| 3 | 断链符号链接、越界符号链接一律拒绝 | `storage.py:_real()` / `list_directory` | 网盘无符号链接概念（rclone VFS 默认也不支持，见 §4.1） |
| 4 | 发布 = 写同目录 `.{name}.{job}.partial` → `fsync` → `os.replace` 原子改名 | `publish.py:35-63` | 无原子 rename；对象存储的 rename 是 copy+delete，网盘连 copy 语义都不保证 |
| 5 | 候选字幕发布 = `open("xb")`（`O_EXCL`）→ `os.link()` 硬链接 → inode 校验 → 删 stage → 目录 fsync + 回滚日志 | `publish.py:151-231` | 无 `O_EXCL`、无硬链接、无 inode、无目录 fsync；崩溃恢复协议整套失效 |
| 6 | 目录列举用 `os.scandir`，读 `st_size` / `st_mtime`，拒绝符号链接项，**每页对最多 10 个媒体文件跑 ffprobe** | `mcp/videocraft_mcp/tools.py:340-420` | 列表 API 有（可达），但对云端文件逐个 ffprobe 需要几十次 Range 往返 |
| 7 | `storage_probe` 用 `O_WRONLY|O_CREAT|O_EXCL` 建探针文件、回读校验、删除、清理目录 | `tools.py:423+` | 网盘无 `O_EXCL`、**明确不支持空文件上传**、删除进回收站而非真正 unlink |
| 8 | 审片页用 `FileResponse` 提供 Range / 206 / 416 | `mcp/videocraft_mcp/review.py` | 百度 `dlink` **支持** `Range`（这是少数对得上的能力，见 §2.4） |
| 9 | ffmpeg / ffprobe / PyAV 直接吃本地路径并随机 seek；转码中间片落本地 tmpfs，只有成片发布到 NAS | `videocraft_core/tasks.py`、`deploy/docker-compose.yml` | 网盘只能整体下载或分段 Range；ffmpeg 无法对 HTTP 直链做任意 seek |
| 10 | 三个根必须存在，`[storage]` 只接受 `roots` + `namespace`，配置层不做「远端存储」抽象 | `videocraft_core/remote_config.py` | 没有存储适配器接口，改后端等于改 12 个工具 + 发布器 + 审片页 |

### 1.1 运行环境实测（2026-12-06）

| 项 | 实测值 | 命令/来源 |
|---|---|---|
| NAS 协议与吞吐 | CIFS 3.0，`dd iflag=direct` 112 MB/s | `dd bs=4M count=64` 读 `raw` 中的 DJI 素材 |
| NAS 卷容量 | 15 TB，已用 14 TB，**可用 1014 GB（94%）** | `df -h /mnt/nas/{raw,projects,output}`（三个共享同一卷） |
| VideoCraft 自身占用 | `raw` 18 GB、`output` 13 GB、`projects` 4 MB | `du -sh` 三个根 |
| 国内 HTTPS 下行 | 42.5 MB/s（206 分片下载，华为云镜像） | `curl -r 0-209715199` |
| 国际 HTTPS 下行 | 0.42 MB/s（cachefly 100 MB 测试文件） | 同一命令；仅一次采样，受线路影响，不作为结论 |
| 宿主机 | 954 GB NVMe（可用 854 GB）、31 GB 内存、1 GbE | `df` / `free` / `sysfs` |
| 容器 | 全部 `read_only: true`、`no-new-privileges`、无 `/dev/fuse`；`/tmp` 1 GB、`work`/`render` 各 2 GB tmpfs | `deploy/docker-compose.yml` |

> **要点：** 「NAS 快满了」是事实，但 VideoCraft 只占约 31 GB。1 TB 余量是被同卷其他数据吃掉的。因此「接网盘」的真实动因应写成「共享卷余量不足」，而不是「素材增长超出预期」。这直接影响方案选型：**加一块盘比接网盘便宜、快、且不改变契约。**

---

## 2. 百度网盘：逐项取证与判定

### 2.1 资质、审核与配额

| 事实 | 出处（更新时间） |
|---|---|
| 未通过/未提交上线审核的应用**仅用于测试**：接口频率 **10 次/小时**、最大用户数 **10 个** | [权限与配额](https://pan.baidu.com/union/doc/%E4%BD%BF%E7%94%A8%E5%85%A5%E9%97%A8/%E6%9D%83%E9%99%90%E4%B8%8E%E9%85%8D%E9%A2%9D/)（2026-07-03） |
| 已通过审核：配额「按需分配（白名单制）」，用户数不限 | 同上 |
| 超限错误码：用户数超限 `20011`、频率/次数超限 `20012`、无接口权限 `20013` | 同上 |
| 使用前必须实名认证、创建应用、完成用户授权 | [上传·能力说明](https://pan.baidu.com/union/doc/%E5%9F%BA%E7%A1%80%E7%BD%91%E7%9B%98%E6%9C%8D%E5%8A%A1/%E4%B8%8A%E4%BC%A0/%E8%83%BD%E5%8A%9B%E8%AF%B4%E6%98%8E/)（2026-09-09） |

**判定：** 10 次/小时意味着未审核状态下连一次「列举 + 取直链 + 下载」的完整读流程都跑不了几轮。任何生产用途都必须先过审核，而审核配额不公开、不可预期，属于**排期风险**而非技术风险。

### 2.2 授权模型与令牌生命周期

| 事实 | 出处 |
|---|---|
| 目录授权（原快速授权）支持**指定目录**或**全盘**，用 `show_dir=1` 触发；返回 `authorized_paths`，调用前必须校验目标路径在范围内 | [目录授权](https://pan.baidu.com/union/doc/%E4%BD%BF%E7%94%A8%E5%85%A5%E9%97%A8/%E6%8E%A5%E5%85%A5%E6%8E%88%E6%9D%83/%E7%9B%AE%E5%BD%95%E6%8E%88%E6%9D%83/)（2026-11-30） |
| `access_token` 默认 **30 天**；`refresh_token` **单次有效**，刷新后必须覆盖旧值；`code` 10 分钟内一次有效 | 同上 |
| 同一应用**再次获取 token 会使上一次的 token 失效** | [接入 access_token FAQ](https://pan.baidu.com/union/doc/faq/%E6%8E%A5%E5%85%A5access_token/)（2022-03-09） |
| 官方不推荐把 token 分发给多客户端；**不支持注销接口**，只能由用户在网盘侧解除授权 | 同上 |
| 授权回调地址必须是公网地址，不能填本地地址 | 同上 |

**判定：**

- 30 天有效期 + 单次 refresh + 「新 token 顶掉旧 token」这条组合，对**单账号多 worker 并发**是致命的：两个容器同时刷新会互相踢掉。多用户场景必须**每用户独立授权**——这恰好和 ADR-0008 的每用户身份模型同构，但也意味着「一个 VIP 账号养全站」在技术上就不成立。
- `authorized_paths` 必须落库并在每次调用前校验，这是新增的一层授权状态，和现有「项目归属」是两套正交的权限模型，需要额外的数据表与审计。

### 2.3 目录边界：这是最关键的矛盾点

官方文档在这一点上**自相矛盾**，且最新的接口文档仍站在保守一侧：

| 文档 | 时间 | 说法 |
|---|---|---|
| 目录授权 | 2026-11-30 | 支持全盘授权，`authorized_paths` 可以是任意目录，适用于「MCP、文件处理、项目协作」 |
| 权限与配额 | 2026-07-03 | 「第三方应用在网盘**只能拥有一个文件夹**用于存储、上传和下载文件，该文件夹必须位于 `/apps` 目录下」 |
| 上传·能力说明 | 2026-09-09 | 「文件必须上传到当前应用可访问的 `/apps/{appname}` 目录」 |
| 下载 | 2026-09-02 | 错误码 `20011` 的修复建议是「确认路径位于 `/apps/<APP_NAME>/`」 |

**判定：** 授权层在向前演进（允许更大范围），**但文件接口层尚未跟进或未在文档中跟进**。可行性评估必须按保守侧假设：**读写都只在 `/apps/{appname}` 内可用**。若要把现有 `raw/<项目>/...` 结构搬过去，等于把所有路径重写成 `我的应用数据/{appname}/<项目>/...`，且这个前缀对用户是可见的、不可裁掉的。

> 这一条也直接否定了「把百度网盘当 transparent 后端」：用户的素材必须先在网盘里被搬进 `/apps` 目录，这一步没有「移动」以外的选择，而移动对大目录是逐文件操作。

### 2.4 读路径（下载）

| 事实 | 出处 |
|---|---|
| 三阶段：`list` 取 `fs_id` → `meta?dlink=1` 取直链 → GET `dlink` | [下载](https://pan.baidu.com/union/doc/%E5%9F%BA%E7%A1%80%E7%BD%91%E7%9B%98%E6%9C%8D%E5%8A%A1/%E4%B8%8B%E8%BD%BD/)（2026-09-02） |
| `dlink` 有效期 **8 小时**；必须拼 `access_token`；必须 `User-Agent: pan.baidu.com`；可能 302 | 同上 |
| **支持 `Range`**（断点续传、分段下载） | 同上 |
| 不允许浏览器直下 >50 MB，超过需原生 App | [下载 FAQ](https://pan.baidu.com/union/doc/faq/%E4%B8%8B%E8%BD%BD/)（2022-03-09） |
| 下载速度「与用户身份有关，会员/超级会员更快」；官方**未给出第三方接口的限速数值** | 同上 |
| 重试建议 3 次、`rid` 保持一致防重复建任务；单任务提交 ≤1 次/秒 | [NAS 服务](https://pan.baidu.com/union/doc/nas%E6%9C%8D%E5%8A%A1/)（2023-04-28） |

**判定：**

- `Range` 可用是唯一一个与现有审片页 `FileResponse` 对得上的能力；理论上可以让审片页直接代理 `dlink`。但直链 8 小时过期、需固定 UA、可能 302，且代理会把「服务端带宽」变成「每用户带宽」。
- **限速是未证实项。** 官方 FAQ 只说「与会员身份有关」，没有数字；`from_apaas=1` 的「极速流量权益」被注明为付费权益，暗示默认下载**不是**极速。缺少可引用的数值，本报告不做定量承诺，只把它列为**验收时必须实测**的项。
- 8 小时直链对长任务不友好：一次 4 小时素材的转码 + 审片可能跨越直链有效期，需要刷新逻辑。

### 2.5 写路径（上传）

| 事实 | 出处 |
|---|---|
| 单文件上限：普通 4 GB、会员 10 GB、超级会员 20 GB；分片数 ≤1024 | 上传·能力说明（2026-09-09） |
| 普通用户分片固定 4 MB；>4 MB 需切片并给每片 MD5 | [上传 FAQ](https://pan.baidu.com/union/doc/faq/%E4%B8%8A%E4%BC%A0/)（2022-03-09） |
| **不支持空文件上传** | 同上 |
| 上传操作 ≤10 万次/天；跨境请求「部分业务有风控拦截，不确定」；同账号频繁换 IP「有可能被封禁」 | 同上 |
| 预上传/分片/创建文件**不支持跨域**，需开发者服务器转发 | 同上 |
| 云端 MD5 与本地 MD5 不同，不能靠 MD5 做端到端校验 | 同上 |

**判定：**

- 4 GB 上限对当前素材（最大 322 MB）够用，但对「4K 长镜头」是硬顶；20 GB 需要该账号是超级会员，**且一旦按多用户设计，就回到「共享会员权益」的禁令**。
- 「不支持空文件」直接判死 `storage_probe` 的探针语义（现有探针写 27 字节，勉强可绕，但 `O_EXCL` 仍无对应）。
- 「不支持跨域」意味着浏览器的直传方案不可用，必须服务端中转——也就是**所有流量都走 1 GbE 出口**，与「省带宽」的直觉相反。

### 2.6 服务条款：这是最硬的一条

官方《使用规范》明确列出的禁止行为包括：

> 「违规作弊、侵犯百度网盘的商业利益，比如**多人共享开发者账号、多人共享个人网盘账号及会员权益**等行为。」
> 「利用个人网盘账号进行**企业建站、图床、搭建网盘迁移工具**等产品行为。」

出处：[百度网盘开放平台简介·使用规范](https://pan.baidu.com/union/doc/)（2022-03-24）。

**判定：** VideoCraft 是**多用户**产品（ADR-0008：5–10 名用户，每用户身份与令牌）。若用一个开发者账号 + 一个超级会员账号为所有用户提供存储，正落在禁令第 2 条。合规做法只有「每用户绑定自己的网盘账号」，那么：

- 每个用户要单独 OAuth，且其网盘必须有空间；
- 每个用户的下载速度取决于该用户自己的会员等级；
- 项目共享（`raw` 是共享素材池）与「各人网盘」在语义上冲突：共享素材要么复制 N 份，要么由一个账号持有并共享给其余人——后者又回到共享禁令。

> 这一条足以单独否决「百度网盘作为主存储」。它和 API 能力无关，是产品形态问题。

### 2.7 NAS 服务（唯一的「官方加速」路径）

百度确实提供 [NAS 服务](https://pan.baidu.com/union/doc/nas%E6%9C%8D%E5%8A%A1/)（2023-04-28）：创建上传/下载任务、支持极速下载、会员激活码、会员直充。但：

- 计费方式是**商务合作**（邮件 `ext_mars-union@baidu.com`），不是自助开通；
- 面向「NAS 设备厂商」，需要硬件类型应用、设备注册与绑定；
- 使用限制里写明「单任务提交 ≤1 次/秒、超时重试 3 次、`rid` 一致」。

**判定：** 这是「和百度谈合作」的路径，不是「开发者接个 API」的路径。对 VideoCraft 当前体量不现实，且依然绕不开 §2.6 的多用户问题。

### 2.8 百度网盘小结

| 维度 | 判定 |
|---|---|
| 能否读写文件 | 能（需审核配额、`/apps` 路径、`dlink` 三阶段） |
| 能否当主存储 | **不能**（无原子发布/硬链接/`O_EXCL`/inode/目录 fsync/本地 seek） |
| 能否当导入源 | **能，但需人工或半自动搬运到 `/apps`** |
| 能否当冷备 | **能，前提是单账号单用户或每用户自带账号** |
| 多用户合规 | **不通过**（共享账号/会员权益被明令禁止） |
| 速度 | **未证实**（官方只给「会员更快」，无数字） |
| 结论 | **冷备 / 导入源可以谈；主存储直接排除** |

---

## 3. 其他候选（对比）

判定口径同上：需要（a）对 10–50 GB 单文件随机字节读取，（b）可续传的大文件上传，（c）产物「写完再可见」，（d）可持续吞吐与明确配额。

### 3.1 总表

| 维度 | 阿里云盘 | 115 | 夸克 | OneDrive / Graph | S3 / OSS / MinIO | 坚果云 WebDAV |
|---|---|---|---|---|---|---|
| 官方开放 API | 有（OAuth2） | 有（OAuth2+PKCE） | **无**（入口 404） | 有（Graph） | 有（S3 API） | 有（标准 WebDAV） |
| 单文件上限 | **5 GB** | 5 GiB；VIP 15 GiB | 无 API | 250 GB | 48.8 TiB（OSS 同级；MinIO 更大） | **500 MB** |
| 随机读 Range | 支持，但并发分段限 3/6，超限 403 | **未文档化** | — | 支持，但**允许忽略并返回 200 全量** | 支持，206 + Content-Range | 支持（HTTP Range） |
| 直链有效期 | 900 秒（认证应用 4 小时） | **未文档化** | — | 预认证 URL「数分钟」 | 预签名可自定义 | 应用密码长期有效 |
| 大文件上传 | 分片但 ≤5 GB | 分片，≤5/15 GiB | — | 分片 <60 MiB、320 KiB 倍数、**必须顺序** | 5 MiB–5 GiB/片，10,000 片 | 整体 PUT，≤500 MB |
| 原子发布 | 无 rename，且不可覆盖 | 无 rename | — | `deferCommit` 近似 | 无 rename，需临时 key + Copy | 无，整体覆盖 |
| 限流透明度 | 明确 QPS 表 | 「细则暂不公开」 | — | 全局 130k 请求/10 秒 + 服务级 | OSS 账号 10,000 QPS | 600 / 1500 次每 30 分钟 |
| 条款风险 | 明文禁止「替代 OSS」 | 禁止分布式/代理集群 | 禁止第三方取链、禁止共享账号 | 无同类条款 | 商业条款 | 无同类条款 |
| 能否做服务端流水线存储 | ✗ | ✗ | ✗ | △ | **✓** | ✗ |

### 3.2 逐个要点

**阿里云盘**（官方文档：`https://www.yuque.com/aliyundrive/zpfszx`，知识库整体更新至 2026-06-29）

- 直链 `expire_sec` 默认 900 秒，2023-12-01 后新应用上限 900 秒；**每次 seek 前都要重新换链**。
- 官方要求分段下载带 `Range`，但**同一用户 1 秒内并发分段数**限普通应用 3 / 认证应用 6，超限 403 —— 与 ffmpeg 多线程读直接冲突。
- 单文件上限 5 GB；上传分片最多 10,000、单片上限 5 GB，但被单文件上限封死。
- 条款（2023-09-07 公告与应用分级文档）：禁止图床/软件床分发、禁止把播放直链放到外部视频站、禁止共享账号与 token，**明确禁止「替代 OSS 提供企业服务」，违者封号**。

**115**（`https://open.115.com/doc/`，总览 2025-04-01，部分页更新至 2026-08/09）

- 单文件：非 VIP ≤5 GiB，尝鲜/体验 VIP ≤15 GiB。
- **官方未写**下载 URL 有效期、是否支持 Range、限流具体数值 —— 随机读建立在未文档化行为上。
- 开发者协议禁止分布式请求、代理服务器集群、多人共享账号与会员权益。

**夸克**

- `open.quark.cn` 404、`developer.quark.cn` 不存在；**官方无开放 API**。
- 《夸克网盘服务协议》（2026-01-30 生效）四.1「账号仅供个人使用，不得提供给任何第三方」；四.4(7) 禁止「通过第三方软件或技术手段获取文件下载地址并公开传播」。服务端多用户流水线正落在禁止面内。

**OneDrive / Microsoft Graph**

- 下载走 302 到预认证 `downloadUrl`，「数分钟内有效」；`Range` 必须发到该 URL，**文档明确说明 Range 可能被忽略并返回 200 全量**（[driveitem-get-content](https://learn.microsoft.com/en-us/graph/api/driveitem-get-content)，updated 2025-08-27）。
- 大文件用 `createUploadSession`：单请求 <60 MiB、分片必须是 320 KiB 整数倍、**必须顺序上传**、`deferCommit` 可延迟到显式提交（[createUploadSession](https://learn.microsoft.com/en-us/graph/api/driveitem-createuploadsession)，updated 2026-12-03）。
- 单文件上限 250 GB（[SharePoint limits](https://learn.microsoft.com/en-us/office365/servicedescriptions/sharepoint-online-service-description/sharepoint-online-limits)，2026-10-06）。
- 中国区由 21Vianet 运营、端点 `microsoftgraph.chinacloudapi.cn`，**token 与全球区不通用**（[deployments](https://learn.microsoft.com/en-us/graph/deployments)，2025-08-29）。

**S3 兼容（AWS S3 / 阿里云 OSS / MinIO）**

- PUT/DELETE **强 read-after-write 一致**（[S3 Welcome](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html)）。
- `Range` 返回 206 + `Content-Range`，**单次 GET 不支持多段 Range**（[GetObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html)）；OSS 支持 Multi-Range（最多 50 段，按段计费）。
- 单对象 48.8 TiB、10,000 片、5 MiB–5 GiB/片（[qfacts](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html)）；OSS 分片上传 ≤48.8 TB、账号 10,000 QPS；MinIO 单对象约 48 PiB。
- 按量计费、无最低消费。
- **仍无原子 rename**：发布要靠「临时 key → CopyObject → 删临时」或「版本化 + 指针对象」。这是工程惯例，不是文档承诺。

**WebDAV / 坚果云**

- RFC 4918（2007-06）9.7：对已存在资源的 PUT **整体替换**；标准未定义分片/部分 PUT；LOCK 为可选。
- 坚果云（[帮助页](https://help.jianguoyun.com/?p=2064)，2021-01-05）：WebDAV 上传**默认 500 MB**；免费版 **每 30 分钟 ≤600 次请求**，付费版 ≤1500 次。500 MB 与 10–50 GB 素材差两个数量级；每 30 分钟数百次请求等于每秒不到 1 次，ffmpeg 的 seek 密度直接爆掉。

### 3.3 小结

- **四家消费级网盘全部出局**，且出局原因各不相同：阿里云盘（5 GB + 直链 900 秒 + 并发分段 3/6 + 条款禁止替代 OSS）、115（5/15 GiB + Range 未文档化）、夸克（无 API + 协议禁止）、坚果云（500 MB + 频控）。OneDrive 只是「有条件可用」：250 GB 与 `deferCommit` 够看，但 Range 可降级为全量、URL 分钟级过期，随机读成本不可控。
- **只有 S3 兼容对象存储在官方文档层面同时满足随机读、大文件、强一致可见、按量计费。** 代价是要自己补一层发布协议（无 rename）。
- **注意：S3 也不解决「扩容」本身。** 如果 MinIO 装在同一块 15 TB 卷上，可用空间不会增加；必须新增物理盘或购买 OSS/COS 容量。

### 3.4 对本期选择的影响

| 目标 | 合适后端 |
|---|---|
| 缓解 NAS 余量 | **加盘 / 换更大 NAS**（最便宜、零改码） |
| 成片归档、异地副本 | S3 兼容（OSS/COS/MinIO 新盘）或百度网盘（单用户场景） |
| 接收外部递来的素材 | 百度网盘 / 阿里云盘（人工导出）→ `stage_in` |
| 长期主存储 | S3 兼容 + 适配器（阶段 4，需 3–6 个月） |

---

## 4. 四种架构方案的代价

先给结论：**B（任务级 stage-in/out）是唯一能以「不破坏现有契约」方式落地的方案；A（挂载）在容器隔离下几乎不可行；C（存储适配器）是重写；D（冷归档）是 B 的子集。**

### 4.1 方案 A：FUSE / WebDAV 挂载成 `raw` / `output`

**做法：** 用 rclone mount 把网盘挂到 `/mnt/cloud`，再把 `[storage.roots]` 指过去。

**为什么不行：**

| 障碍 | 证据 |
|---|---|
| 容器 `read_only: true`、无 `/dev/fuse`、无 `CAP_SYS_ADMIN` | `deploy/docker-compose.yml` 的 `x-common` |
| rclone VFS **默认不支持符号链接**（需 `.rclonelink` 转换），而现有代码把符号链接一律判为越界 | [rclone mount](https://rclone.org/commands/rclone_mount/)「Symlinks」节 |
| 缓存模式 off/minimal 下：文件不能同时读写、写句柄不能 seek、`O_APPEND`/`O_TRUNC` 被忽略 | 同上，各 cache mode 的限制列表 |
| 要支持随机写必须 `--vfs-cache-mode full`，缓存目录吃本地盘（现有 854 GB 可用，但这是「用本地盘换网盘」） | 同上 |
| 对象式后端上的 rename = 复制 + 删除，`os.replace` 的原子性不成立 | 同上（VFS 对后端语义的适配说明） |
| 两处并发写入同一 VFS 缓存会互相破坏 | 同上（「不应让两个 rclone 共用同一缓存」） |
| 发布器每 512 KB 一次心跳 + `fsync`，在 FUSE 上会被放大成大量小写 | `publish.py:PUBLISH_CHUNK = 512*1024` |

**残余价值：** 如果只是「让人手工看一眼网盘里的素材」，挂载在**宿主机**（不进容器）是可用的。但它不能进 `[storage.roots]`。

### 4.2 方案 B：任务级 stage-in / stage-out（推荐的最小切口）

**做法：** 保持三个根仍是本地/NAS；新增两个显式动作：

1. `stage_in(source_uri) -> nas://raw/<项目>/<文件>`：把外部对象（网盘 `dlink`、S3 `GetObject`、HTTP URL）分块下载到 `raw`，走现有的 `.partial` + `fsync` + `os.replace`。
2. `stage_out(nas://output/...) -> 外部对象`：把成片分块上传。

**为什么可行：**

- 下载/上传都是**顺序流**，不要求随机 seek、不要求 rename 跨系统；
- 落地端仍是本地 POSIX，`publish.py` 一行不用改；
- 任务执行期间 ffmpeg 仍读本地文件，性能与现在一致；
- 12 个工具的 URI 契约完全不变——新动作是**新增入口**，不是替换后端。

**代价：**

- 需要一份「外部对象 ↔ 本地文件」的映射与幂等记录（避免重复下载）；
- 需要处理大文件的中断续传（`Range` / multipart）；
- `raw` 是只读根——stage-in 必须由 MCP 服务以「发布者」身份写入，等于给 `raw` 开一个受控写入通道。这与现有「`raw` 永远只读」的安全模型冲突，**必须用独立工具 + 管理员权限 + 审计日志**，不能复用普通写路径。

**变体 B'：只做 `stage_out`（导出）**，不动 `raw` 的只读性，风险最小；适合「成片归档到网盘」这一单一诉求。

### 4.3 方案 C：直接实现存储适配器（替换 `StorageResolver`）

**做法：** 定义 `StorageBackend` 接口（list/stat/open/rename/link/fsync），分别实现本地与云端。

**为什么代价最高：**

- 需要改 `storage.py`、`publish.py`、`tools.py` 的三个工具、`review.py`、`tasks.py` 的入参类型，以及全部契约测试；
- 云端实现必须**模拟** `os.link` 与 inode 身份（候选字幕的「不覆盖」语义靠它）——模拟只能是「写一份新对象 + 记录 ID」，崩溃恢复的语义随之改变，需要重新设计回滚协议；
- `FileResponse` 的 Range 需要改成「代理 Range」或「签名直链」，审片页的签名链接模型（ADR-0007）要重做；
- 12 个工具里 **10 个**受影响（见 §5）。

**结论：** 只有在「确定要长期以对象存储为主存储」时才值得做，且应该**先做接口抽象 + 本地实现**，验证抽象不漏 POSIX 语义，再接云端。这是一条 3–6 个月的路，不是一次改造。

### 4.4 方案 D：冷归档 / 导入导出混合

**做法：** NAS 仍是热层；网盘只存「项目结束后不再访问的原始素材」和「交付成片」。用 B 的两个动作实现。

**判定：** 这是 B 的子集，**风险最低、收益最直接**（直接把 `raw` 的历史项目搬走，缓解共享卷余量）。建议作为第一阶段。

### 4.5 四方案对比

| 维度 | A 挂载 | B stage-in/out | C 适配器 | D 冷归档 |
|---|---|---|---|---|
| 改动 12 工具契约 | 不改（但语义悄悄变） | 不改 | 改 10 个 | 不改 |
| 改动容器/部署 | 大（要 FUSE、要 writable root） | 小（复用现有容器） | 中 | 小 |
| 破坏原子发布 | **是** | 否 | 需重设计 | 否 |
| 性能 | 差（每次 seek 走网络） | 好（本地读） | 取决实现 | 好 |
| 工期 | 2–4 周（且大概率返工） | 1–2 周 | 3–6 月 | 1 周 |
| 风险 | 高 | 低 | 高 | 最低 |
| 适用 | 不推荐 | **推荐** | 仅长期对象存储 | **推荐先做** |

---

## 5. 对 12 个 MCP 工具契约的影响矩阵

| # | 工具 | 存储依赖 | 网盘直连 | B/D 方案 | 说明 |
|---|---|---|---|---|---|
| 1 | `videocraft_selfcheck` | `check_roots` 三根存在 + 池状态 | 需改判定 | **无影响** | 根仍是本地/NAS；新增外部后端不应进入 `all_ok` 的阻塞条件 |
| 2 | `probe_media` | ffprobe 本地路径 | 需先下载 | **无影响** | stage-in 后仍是本地文件 |
| 3 | `extract_frames` | `ffmpeg -ss` 随机 seek + 本地临时目录 | 不可行 | **无影响** | |
| 4 | `list_directory` | `scandir` + `stat` + 符号链接拒绝 + 每页 10 次 ffprobe | 需重写；ffprobe 走网络极慢 | **无影响** | 现有实现已把「列目录」做成「带媒体探测」，这是最不适合远端的工具 |
| 5 | `storage_probe` | `O_EXCL` 建/读/删 + 目录清理 + `raw` 写拒绝 | **不可实现** | 需扩语义 | 网盘无 `O_EXCL`、不支持空文件；若接外部后端，应新增独立探针而不是复用 |
| 6 | `strict_subtitles` | 本地视频解码（PyAV/faster-whisper） | 需先下载 | **无影响** | |
| 7 | `transcribe_candidate` | 同上 | 需先下载 | **无影响** | |
| 8 | `submit_assemble` | 多源本地读 + 本地临时渲染 + 发布 rename | **不可行** | **无影响** | 渲染中间片本来就在 tmpfs |
| 9 | `burn_subtitles` | 本地读 + 发布 | **不可行** | **无影响** | |
| 10 | `create_review_link` | `FileResponse` Range on 已发布路径 | 可代理 `dlink` | **无影响** | 唯一「网盘能对上」的能力，但不值得为它改架构 |
| 11 | `get_job_status` | 无存储 I/O | 无影响 | **无影响** | |
| 12 | `cancel_job` | 无存储 I/O | 无影响 | **无影响** | |

> **要点：** 「网盘直连」列里只有 #10 是绿的。这也解释了为什么「先用网盘做个 demo」会给人「能用」的错觉——审片能看，但发布、探针、抽帧全都建立在 POSIX 上。

---

## 6. 推荐路线与分期

### 阶段 0（现在，零代码）

1. **不接网盘做存储。** 先确认扩容诉求的真实来源：`du` 显示 VideoCraft 只占 31 GB，1 TB 余量被同卷其他数据占用。**先和 NAS 的其余使用者对账**，再决定要不要加盘。
2. 若只是「素材无处放」，加一块 4–8 TB 盘或换更大 NAS 的成本远低于接网盘的工程量。

### 阶段 1（1–2 周）：`stage_out` 导出

- 新增「把 `output` 下的成片推到外部对象」的动作，先支持 S3 兼容（MinIO/OSS/COS），百度网盘作为可选后端。
- 不改 `raw` 只读性，不动 12 工具契约。
- 验收：一次 300 MB 成片上传 + 回读校验；断网重试；幂等（同 URI 不重复上传）。

### 阶段 2（2–3 周）：`stage_in` 导入

- 新增管理员专用 `stage_in`，写入 `raw/<项目>/` 时走现有 `.partial` + `fsync` + `os.replace`。
- 必须：独立工具名、管理员权限、审计日志、来源 URI 白名单（否则变成 SSRF 入口）。
- 验收：从网盘拉一个 300 MB 素材 → `probe_media` → `extract_frames` 全链路通过；中断后不产生半个文件。

### 阶段 3（按需）：冷归档策略

- 为「项目结束 N 天」的 `raw/<项目>` 生成归档清单，`stage_out` 后从 NAS 删除。
- 保留「归档索引」以便回取；删除前必须有可验证的远端副本（大小 + 校验和）。

### 阶段 4（仅在确定长期对象存储时）：存储适配器

- 先抽象接口 + 本地实现 + 全量契约测试通过，再谈云端实现。
- 在此之前不要动 `StorageResolver`。

---

## 7. 风险与未决问题

| # | 问题 | 影响 | 处置 |
|---|---|---|---|
| R1 | 百度「全盘授权」与「只能 `/apps`」文档冲突 | 可能做完才发现路径不可用 | 进控制台实测一次 `meta`/`download` 对非 `/apps` 路径的返回；以实测为准 |
| R2 | 第三方下载限速无官方数值 | 无法承诺导入/导出时长 | 用真实账号做 1 GB 下载计时，记录到验收报告 |
| R3 | 未审核配额 10 次/小时 | 开发期无法联调 | 先申请上线审核，或只做离线脚本 + 人工触发 |
| R4 | 多用户共享账号违反使用规范 | 账号封禁、法律风险 | **不做**；如需网盘，只能每用户自带账号 |
| R5 | `raw` 只读模型被 `stage_in` 打破 | 越权写入 / 供应链风险 | 独立工具 + 管理员 + 审计 + 来源白名单 |
| R6 | 4 GB / 20 GB 单文件上限 | 长素材无法上传 | 归档前检查大小，超限则分卷或改用对象存储 |
| R7 | 8 小时直链过期 | 长任务中断 | 导入任务按「分片 + 续传」设计，不依赖单一直链 |
| R8 | 跨境访问风控不确定 | 海外节点不可用 | 明确「仅国内出口」；不做海外部署假设 |
| R9 | 对象存储无原子 rename | 「写完才可见」不成立 | 用「临时 key → Copy → 删」或「版本化 + 指针对象」，并把「指针切换」作为唯一的发布事实 |

### 明确未证实的事项

- 百度网盘第三方接口的**具体限速值**（只找到「会员更快」的定性描述）。
- 「全盘授权」是否已对文件类接口生效（授权文档与接口文档互相矛盾）。
- 115 的下载 URL 有效期、Range 支持、限流数值（官方文档未写）。
- 阿里云盘语雀知识库只标注整体更新时间（2026-06-29），不逐篇标注，条款可能已变化。
- AWS S3 / OSS 的若干页面未渲染「最后更新日期」，数字以查阅日为准。
- 网盘作为**长期**存储的成本（会员价格会变，且多用户场景下每人一份会员的成本未被评估）。

---

## 8. 一句话回答

> **百度网盘可以作为「素材导入源」和「成片冷备」，不能作为 VideoCraft 的主存储；消费级网盘（阿里云盘 5 GB、115 5/15 GiB、坚果云 500 MB、夸克无 API）全部装不下 10–50 GB 母版，只有 S3 兼容对象存储在文档层面达标。真正该先做的是给 NAS 加容量，其次是用 `stage_out` / `stage_in` 两个显式动作把外部存储接在边缘，而不是把它伪装成本地文件系统。**

---

## 附：证据清单

| 主题 | 链接 | 更新时间 |
|---|---|---|
| 权限与配额 | https://pan.baidu.com/union/doc/使用入门/权限与配额/ | 2026-07-03 |
| 目录授权 | https://pan.baidu.com/union/doc/使用入门/接入授权/目录授权/ | 2026-11-30 |
| 下载 | https://pan.baidu.com/union/doc/基础网盘服务/下载/ | 2026-09-02 |
| 上传·能力说明 | https://pan.baidu.com/union/doc/基础网盘服务/上传/能力说明/ | 2026-09-09 |
| 上传 FAQ | https://pan.baidu.com/union/doc/faq/上传/ | 2022-03-09 |
| 下载 FAQ | https://pan.baidu.com/union/doc/faq/下载/ | 2022-03-09 |
| 管理文件 FAQ | https://pan.baidu.com/union/doc/faq/管理文件/ | 2022-03-09 |
| 接入 access_token FAQ | https://pan.baidu.com/union/doc/faq/接入access_token/ | 2022-03-09 |
| NAS 服务 | https://pan.baidu.com/union/doc/nas服务/ | 2023-04-28 |
| 开放平台使用规范 | https://pan.baidu.com/union/doc/ | 2022-03-24 |
| AWS S3 multipart 限额 | https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html | 未标注 |
| AWS S3 GetObject / Range | https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html | 未标注 |
| 阿里云盘开放平台 | https://www.yuque.com/aliyundrive/zpfszx | 知识库 2026-06-29 |
| 115 开放平台 | https://open.115.com/doc/ | 总览 2025-04-01 |
| 夸克网盘服务协议 | https://terms.alicdn.com/legal-agreement/terms/c_platform_service_agreement/20260130142844546/20260130142844546.html | 2026-01-30 生效 |
| Graph driveItem get-content | https://learn.microsoft.com/en-us/graph/api/driveitem-get-content | 2025-08-27 |
| Graph createUploadSession | https://learn.microsoft.com/en-us/graph/api/driveitem-createuploadsession | 2026-12-03 |
| OneDrive/SharePoint 250 GB 上限 | https://learn.microsoft.com/en-us/office365/servicedescriptions/sharepoint-online-service-description/sharepoint-online-limits | 2026-10-06 |
| Graph 中国区部署 | https://learn.microsoft.com/en-us/graph/deployments | 2025-08-29 |
| 阿里云 OSS 使用限制 | https://help.aliyun.com/zh/oss/product-overview/limits | 未渲染日期 |
| RFC 4918 (WebDAV) | https://www.rfc-editor.org/rfc/rfc4918 | 2007-06 |
| 坚果云 WebDAV 限制 | https://help.jianguoyun.com/?p=2064 | 2021-01-05 |
| rclone mount / VFS | https://rclone.org/commands/rclone_mount/ | — |

---

## 附 A：「POSIX 语义」在本项目里具体指什么

### A.1 先分清「接口」和「语义」

- **接口**（shape）：有哪些操作、参数长什么样。例如「按路径读一个文件」「把内容写到某个路径」。
- **语义**（guarantee）：这些操作在并发、崩溃、错误时**保证什么**。例如「rename 要么完全生效、要么完全没发生，读者永远看不到中间态」。

云盘 API 给的是**接口**（GET/PUT/LIST），不是**语义**。所以「能读写文件」和「能当 VideoCraft 的存储」是两件事。同理，rclone mount 给你一个 POSIX **接口**（`open`/`write`/`rename` 都能调），但不保证 POSIX **语义**——限制清单见 §4.1。

### A.2 本项目实际用到的 8 条保证

| # | 保证 | 系统调用 / 语义 | 代码里用它做什么 | 没有它会怎样 |
|---|---|---|---|---|
| 1 | **路径解析到真实对象** | `realpath`：逐段解析、处理 `..` 与符号链接 | `resolve_uri` 用 `Path.resolve(strict=True)` + `relative_to` 做越界拦截 | 无法证明「这个 URI 没逃出 root」；沙箱边界失效 |
| 2 | **同目录 rename 原子** | `rename(2)`：同一文件系统内替换目标，读者只看到旧或新 | `publish_file`：`.partial` → `fsync` → `os.replace` | 崩溃后留下半个 MP4，且**无法区分「发布中」和「已发布」** |
| 3 | **独占创建** | `open(O_CREAT\|O_EXCL)`：存在即失败，内核级 test-and-set | 候选发布 stage 文件、`storage_probe` 探针 | 两个任务可同时「创建」同一路径，后写覆盖先写 |
| 4 | **硬链接** | `link(2)`：两个目录项指向同一 inode；目标存在返回 `EEXIST` | `CandidatePublisher` 用 `os.link` 实现「不覆盖发布」 | 只能「先查后写」，中间存在竞态窗口（TOCTOU） |
| 5 | **对象身份稳定** | `stat` 返回 `(st_dev, st_ino)`，不随内容变化 | 发布后校验 inode 未变；回滚时只删「自己那份」 | 无法确认写入的文件是不是自己写的，可能删掉别人的产物 |
| 6 | **持久化屏障** | `fsync(fd)`，含对目录 fd 的 fsync | 内容落盘后再 rename；目录项落盘后才算发布 | 断电/容器重启后 rename 可能丢失，出现「文件在、名字不在」或反之 |
| 7 | **可 seek 的文件描述符** | `lseek` / `pread`：任意偏移读，页缓存 | ffmpeg/ffprobe 解析 moov、抽帧；审片页 `FileResponse` 发 206 | 每次 seek 变成一次 HTTP 往返；MP4 尾部的 moov 要整文件重下 |
| 8 | **unlink 即消失** | `unlink(2)`：目录项立即移除 | 清理 `.partial`、回滚已发布的配对文件 | 删了还在回收站，空间不释放；「清理成功」不可信 |

> 补充：`readdir` 顺序、`st_mtime`、`uid/gid`、`mode` 也在用，但它们只影响展示与权限，不影响正确性——所以没进上表的核心 8 条。

### A.3 为什么 SMB/CIFS 算，而网盘 API 不算

SMB 是**文件系统协议**：内核 VFS 把它当成一个挂载点，上面 8 条由服务端 + 客户端共同兑现（本项目实测读 112 MB/s，rename/link 均可用）。网盘是**对象/文档 API**：没有挂载点、没有 inode、没有目录项，应用层只能「下载—处理—上传」，中间态由应用自己编。

判断一个后端有没有 POSIX 语义，不用看厂商宣传，跑这 6 个测试即可：

1. 对已存在的目标执行 rename，是否原子（并发读者是否可能读到空/半文件）；
2. 对已存在的路径执行 `O_EXCL` 创建，是否稳定返回 `EEXIST`；
3. 对同一 inode 建硬链接，两个名字的 `st_ino` 是否相同；
4. 写完后 `fsync` 再断电/重启，数据与目录项是否都在；
5. 对 10 GB 文件随机 seek 1000 次，耗时是否与文件大小无关；
6. `unlink` 后空间是否立即释放、路径是否立即 404。

**任何一条不满足，就不该把它放进 `[storage.roots]`。** 这也是为什么本报告的推荐是「stage 在边缘」而不是「挂载成根」。
