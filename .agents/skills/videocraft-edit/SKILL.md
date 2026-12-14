---
name: videocraft-edit
description: 连接 VideoCraft 远程 MCP 并执行剪辑：预检、把已确认的删除清单转成 shots 提交合成、轮询验收、按本次 storyboard 生成校订字幕中间态并经 `burn_subtitles` 烧录硬字幕、记录与清理；也用于排查 401、OUTPUT_EXISTS、TOOL_TIMEOUT、INVALID_URI、PREVIEW_TOO_LARGE 等工具报错。判读、删除清单与字幕校订表由 videocraft-cut-decision 负责。
---

# VideoCraft 远程剪辑执行

**核心原则**：只执行已在服务端测试环境跑通的行为；工具契约以 `docs/agents/editing-mcp-capability-matrix.md` 为**单一事实源**，不在本文档复制参数表。媒体与产物都在 NAS，客户端工作目录只放轻量记录，不复制媒体、不安装任何额外工具。

OpenCode 按 `description` 把本 skill 列入 `<available_skills>`，由 agent 按需加载；也可直接点名 `videocraft-edit`。

## 0. 运行环境（地址固定，不要改）

<!-- web-omit -->
本 skill 运行在客户端（Windows 侧）工作目录的 OpenCode V2 项目根；服务端开发环境不参与剪辑流程。
<!-- /web-omit -->

| 项 | 固定值 |
|---|---|
<!-- web-omit -->
| MCP | 服务端测试环境 `http://192.168.88.4:8000/mcp`；客户端项目根 `opencode.json` 里 `oauth: false` + 静态 Bearer |
| 令牌 | `opencode.json` 用 `{env:VIDEOCRAFT_MCP_TOKEN}` 引用，**不写进任何文件、命令行或日志** |
<!-- /web-omit -->
| 命名空间 | `test` |
| 素材 | `nas://raw/<项目>/`（只读） |
| ASR 候选 | `nas://projects/test/<项目>/asr/`（按契约模板写 URI；目录由服务端自动创建，无需预建） |
| 成片 | `nas://output/test/<项目>/` |
<!-- web-omit -->
| NAS SMB | `\\192.168.100.58\videocraft-{raw,projects,output}`（局域网下可顺畅访问音视频；raw 只读） |
<!-- /web-omit -->
| 成片规格 | 1920×1080 / 60 fps |

<!-- web-omit -->
> `oauth: false` 是直连静态 Bearer 的关键，**不要删**；删掉后 OpenCode 会进入 OAuth，而测试环境没有授权服务器，必然卡在 401。

无 IDE MCP 面板时用 PowerShell 静态 Bearer 直连 HTTP：先 `initialize` 并取响应头 `mcp-session-id`，再发无 id 的 `notifications/initialized`，之后 `tools/call` 带 `Mcp-Session-Id`；SSE 响应取 `data:` 行解析。骨架（`TOKEN` 只从环境读，不进文件/命令行）：

```powershell
$u='http://192.168.88.4:8000/mcp'; $h=@{Authorization="Bearer $env:VIDEOCRAFT_MCP_TOKEN";'Content-Type'='application/json';Accept='application/json, text/event-stream'}
$r=Invoke-WebRequest $u -Method Post -Headers $h -Body '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"vc","version":"1"}}}' -UseBasicParsing
$h['Mcp-Session-Id']=([string]$r.Headers['mcp-session-id']).Trim(); $null=Invoke-WebRequest $u -Method Post -Headers $h -Body '{"jsonrpc":"2.0","method":"notifications/initialized"}' -UseBasicParsing
$j='{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"videocraft_selfcheck","arguments":{}}}'; $x=Invoke-WebRequest $u -Method Post -Headers $h -Body $j -UseBasicParsing; (($x.Content -split "`n"|?{$_ -like 'data:*'})[0].Substring(5)|ConvertFrom-Json).result.content[0].text
```
<!-- /web-omit -->

## 1. 预检（干净客户端先跑这一段）

**首次接入**：确认 `<available_skills>` 同时列出两个流程 skill、契约文档 `docs/agents/editing-mcp-capability-matrix.md` 存在。<!-- web-omit -->换了客户端环境时，确认令牌已由进程继承、`oauth: false` 仍在；IDE 内置 MCP 面板显示「需要认证」时改用 `oauth: false` 的直连客户端（或 PowerShell 静态 Bearer 直连），不要据此判定服务不可用。再确认三处 SMB 共享可读可写（raw 只读）。<!-- /web-omit -->

调用 `videocraft_selfcheck`，逐项确认；任一不满足即停止并给出可执行文案（区分未连内网 / 服务未启动 / 令牌无效 / NAS 未挂载 / asr 模型未就绪）：

- `ok`、`core_ok`、三个存储根 healthy、worker alive；`capabilities.nvenc.status` 只把 `ok` 视为可用。容器化部署会多出纯加法字段 `pools` / `deployment`，且 `asr.status` 由 asr 池的 `model_ready` 推导——判定口径见 `docs/agents/editing-mcp-capability-matrix.md` 的「Deployment口径」；不要因为多出字段就当作契约变更，也不要在技能里复制字段表。
- `tools/list` 含契约文档列出的 14 个工具（含 `list_projects`、`burn_subtitles`、`create_review_link`、`confirm_edit_plan`）；`capabilities.subtitle_namespace` 必须为 `test`；`capabilities.asr.status` 必须为 `configured`。若为 `unavailable`，说明 asr 池没有 worker 报 `model_ready=true`：等该池就绪（必要时由运维重启 asr 容器）后重跑 selfcheck，不按令牌/NAS 故障排查，也不改客户端配置；若 `pools` 字段缺失（宿主兼容模式），`asr.status` 按原逻辑仍存在，按能力矩阵「Deployment口径」处理，不当成契约变更。
- 显式调用 `storage_probe`：raw `write_denied=passed`，projects/output 的 create/read/delete/cleanup 均 `passed`。
- 用 `list_directory` 读取素材清单与输出基线，遍历分页 cursor 至结束；**URI 不带尾部 `/`**；输出基线用项目级 URI（如 `nas://output/test/<项目>`），只给到 `nas://output/test` 会被拒；目录尚不存在时返回空 `entries`，可当基线，且**不代表不可写、不是阻塞**。
- **开项目验收点**：先调 `list_projects`（无入参）取当前用户已认领项目；若本次沿用已有项目，直接取其 `uri` 的项目段，不要猜名或试错拼路径。开新项目才确定唯一项目名（不复用历史；试点期项目名带个人前缀，避免全局撞名），按契约速查的模板提交一段真实 `transcribe_candidate`（`nas://projects/test/<项目>/asr/<文件名>.txt` + 同目录 `.srt`），确认 `queued → succeeded`；这段可直接作为第一段话术的候选产物，不重复提交。项目目录由服务端自动创建，**不预建目录、不新增 MCP 接口、不改写到 `output`**。失败时原样记录 `error_code` / `error_detail` 再按故障表处置，不得自行归因或整体停机。
- **项目入口只有一条**：会话里给出项目名 → 首段 `transcribe_candidate` → 服务端建目录。用户在 OpenCode「添加项目 / 打开项目」对话框看到「无法读取此文件夹」时，这是控制面对 `/api/fs/*` 的固定 403（防止经 `/proc/self/environ` 外带 MCP Token 与网关令牌），属于预期行为；按上述会话流程继续即可，不把它判为项目不存在、令牌失效或 NAS 故障，也不改用 SSH 在服务端预建目录。
- 任何工具失败都先原样记录 `error_code` / `error_detail`，再决定下一步；不要把推断当成错误信息。
- 不要在日志或命令行打印令牌。

## 2. 审批闸门（不可绕过）

删除清单状态不是「已确认」时，停在判读与草稿：**不调用 `confirm_edit_plan` 或 `submit_assemble`**。「已确认」只能由用户置位，且必须在合成之前；第 5 步只回填实际结果，不得事后补写确认。

删除清单由 `videocraft-cut-decision` 产出；用户一次确认时可能勾掉删除项或改写空镜区间，以确认后的版本为准。字幕中间态另需用户一次确认（见 3.5）；未确认不得当作定稿字幕。

统一闸门顺序：判读清单 → 用户确认 → `confirm_edit_plan` → `submit_assemble`。调用 `confirm_edit_plan(project, storyboard, note?)` 提交结构化 storyboard，摘要由服务端计算；未通过时 `submit_assemble` 返回 `CONFIRMATION_REQUIRED`，不入队。字幕中间态同为「校订表确认后再 `burn_subtitles`」。第 5 步只回填实际结果，不得事后补写确认。

**硬阻塞与待补信息分开**：只有连接 / 预检 / 上述闸门失败才整体停止。空镜入出点等待用户回填、`extract_frames` 拿不到帧等属于「待补信息」，清单里写「待用户指定」即可继续推进 ASR 与草稿，由一次确认闸门收口；不得因此停掉整条流程。

## 3. 编排与提交

- 把删除清单的「保留片段」按时间顺序转成 shots：每个 clip 用 `video`、`audio`（同源 URI）、`start`、`audio_start`（与 `start` **同值**）、`duration`。
- 空镜作为独立 shot 插入，使用清单里用户审定的入出点，保留自身 `audio`；不得复用历史样例的区间或偏移值。
- storyboard 顶层 `title` / `size` / `fps`；`size` 固定 `[1920,1080]`，成片用 `fps=60`。
- `output_uri` = `nas://output/test/<项目>/<唯一文件名>.mp4`，唯一命名、不覆盖；重复目标返回 `OUTPUT_EXISTS` 时换名，不绕开。
- 提交后轮询 `get_job_status(job_id)`；`state=succeeded` 且 `stage=publishing` 才算完成。

## 3.5 字幕中间态（LLM 校订后）

- 校订表由 `videocraft-cut-decision` 产出，写进生成脚本常量；脚本只做词级确定性替换，**不删语音、不改语序、不动原时间轴**。
- SRT 时间轴从**本次 storyboard** 的 shots `start` / `duration` / 累计起点现算：按「原片 cue 区间 ∩ shot 源区间」映射，被删区间的 cue 自动丢弃；**禁止复用历史偏移值**。
- **SRT 一律 UTF-8 无 BOM**：校订脚本与任何另存 / 复制都显式按 UTF-8 读写、不写 BOM。Windows 上禁止用默认编码的 `>` / `Out-File` 或「另存为 ANSI / UTF-8 with BOM」产出 SRT——UTF-8 中文字节若被按 GBK/GB18030 或 Latin-1 解码后重写，就变成 `鍡?` / `å¤§å®¶å¥½` 这类 mojibake，烧进成片后全片乱码，而 `burn_subtitles` 不报错。烧录前回读待烧 SRT：以 UTF-8 解码不得出现 U+FFFD 或上述 mojibake 特征、首字节不得为 `EF BB BF`；存疑时与 `transcribe_candidate` 的干净候选比对后重生成。
- **烧录用的 `srt_uri` 必须在 output 根**：测试环境是容器化部署，encode 池只挂 `raw`(ro) + `output`(rw)，**不挂 `projects`**。把 `nas://projects/...` 的 SRT 直接传给 `burn_subtitles`，任务会在 `starting` 阶段就报 `NAS_UNAVAILABLE: root 'projects' not mounted or inaccessible`，不会进入编码、也不会生成成片。这与 `storage_probe` / `list_directory` 正常并不矛盾：那两项跑在 MCP 容器（挂了三根），烧录跑在 encode 容器。
<!-- web-omit -->
- 若校订 SRT 源自 `transcribe_candidate` 的 `nas://projects/test/<项目>/asr/` 候选，**先把校订后的 SRT 经 SMB 复制到 `output` 项目目录**（客户端自带文件操作，不装工具），再提交复制后的 `nas://output/test/<项目>/<文件名>.srt`。ASR 候选仍按契约写 `projects`；这一步只改烧录输入，两者不混淆。
<!-- /web-omit -->
- 浏览器形态<!-- web-omit -->（无需 SMB 搬 SRT）<!-- /web-omit -->：先调 `create_review_link(video_uri, srt_uri)` 签发审片链接（两个 URI 同一项目；链接固定 12 小时、不含令牌），用户在审片页看片并保存字幕修订——修订总是写到所签项目 `output` 根的 `<原名去 -revN>-revN.srt`（即使所签字幕在 `projects` 下）；把生成的 `-revN` 修订路径直接作为 `srt_uri` 调 `burn_subtitles`，不必再复制。
- 硬字幕由远程 `burn_subtitles(video_uri, srt_uri, output_uri)` 完成：`video_uri` 用无字幕母版、`srt_uri` 用上述 output 根的校订 SRT、`output_uri` 用同项目唯一 `.mp4`。服务端固定 `nvenc_1080_final` + 音频 copy，**只经 MCP，不用 SSH / 服务端 CLI**。
- 提交后轮询 `get_job_status(job_id)`；`state=succeeded` 且 `stage=publishing` 才算烧录完成。`OUTPUT_EXISTS` 换唯一名、`OUTPUT_CONFLICT` 说明同目标已有活跃任务，都不绕开不覆盖约束。
- 中间态片子 + 外挂 SRT + 校订表一起交付，唯一命名、不覆盖；用户一次确认后才定稿，校订表须可逐条推翻。
- 不调用 `strict_subtitles` 重新对齐（会改变断句并输出 `needs_review`）；若要启用需另行评估。
- 用户确认后：把中间态登记为最终交付成片（**不改名、不重编码、不覆盖无字幕母版**），回填校订报告 / 删除清单 / 台账状态为「已确认」，清理无用的审片版与中间母版，保留外挂 SRT、ASR 候选证据与审批记录。

## 4. 验收

- 与预检的输出基线比对，确认未覆盖既有文件；记录 job_id、duration、size_bytes。
- 成片 1920×1080 / 60 fps / 有音轨；时长 ≈ 各保留片段 + 空镜时长之和。
- 被删区间的语音确实消失、保留段音画同步：<!-- web-omit -->用客户端 SMB 看片听音复核，或<!-- /web-omit -->用 `probe_media` 复核规格；不做过的检查不得宣称做过。
- 字幕中间态：抽查校订后 SRT 无残留错词、尾部 cue 落在成片时长内；可用 `extract_frames` 抽帧比较母版与硬字幕版的底部 / 顶部像素差异，确认字幕确实烧上且只出现在有字幕时段。抽查须同时确认中文可读（不是 `鍡?` / `å¤§å®¶å¥½` 一类乱码）且文件无 UTF-8 BOM；发现乱码即按 §3.5 重生成，不以「文件存在 / 烧录成功」当作字幕合格。

## 5. 记录与清理

回填删除清单的实际执行结果、成片路径 / 大小 / 时长、任务 ID、方案偏差与待定项；更新 `.scratch/` 进度台账。清理中间预览与临时产物，保留审批记录、候选稿与判读证据。

验收产生的临时目录用服务端受控 `rm` 清理（运维动作，不属于剪辑步骤；剪辑仍只经 MCP）。<!-- web-omit -->客户端 SMB 对 UNC 路径的删除若被安全删除守卫拒绝，保留产物并在台账记路径，不重试等价删除。<!-- /web-omit -->

## 常见故障

| 现象 | 原因与处置 |
|---|---|
<!-- web-omit -->
| 401 / 工具列表为空 | 确认 `oauth: false` 还在、`VIDEOCRAFT_MCP_TOKEN` 已设置并被进程继承；改环境变量后重开应用 |
<!-- /web-omit -->
| `INVALID_URI: empty/dot/dotdot path segment` | `list_directory` 的 URI 带了尾部 `/`，去掉即可 |
| `INVALID_URI` 且 detail 给出 `nas://raw/<path>` 或 `nas://projects` / `nas://output` 的项目级形状 | 非 `raw` 根只给到 namespace 一级（如 `nas://output/test`）；按 detail 的形状补上项目名。**这是 URI 结构校验，不是写入权限故障** |
| `INVALID_URI` 且 detail 给出 `nas://projects/test/<项目>/<文件名>.txt` 与 `.srt` 形状 | 候选输出 URI 结构不合规：层级不足、`namespace` 段错、两个输出不同目录或后缀不对。按契约速查模板写 `nas://projects/test/<项目>/asr/<文件名>.txt` + 同目录 `.srt`；**与项目目录是否存在无关，不要去建目录、改路径或改写到 `output`** |
| `TRANSCRIBE_FAILED` 且 detail 含 `no audio track` | 素材无音轨：记为「无语音」，不重试、不按服务故障排查，跳过该素材的 ASR 继续流程 |
<!-- web-omit -->
| `NAS_UNAVAILABLE` / `root 'projects' not mounted or inaccessible` | encode 池不挂 `projects`，烧录的 `srt_uri` 落在 `nas://projects/...`，**不是 NAS 整体故障**：先不要查挂载或令牌。把校订 SRT 经 SMB 复制到 output 项目目录（如 `\\192.168.100.58\videocraft-output\test\<项目>\<文件名>.srt`），改用 `nas://output/test/<项目>/<文件名>.srt` 重新提交，`output_uri` 另取唯一名，不重试同一目标 |
<!-- /web-omit -->
| `worker_warning=WORKER_UNAVAILABLE` | 容器化模式目标 kind 所属池无存活 worker；`ok:true` **不代表健康受理**。查 `selfcheck.pools` 对应池 `alive`/`workers[].model_ready`，等待或由运维重启该池后重查任务；不要重复提交同一目标 |
| `TOOL_TIMEOUT` | CPU 冷加载 >60s；服务端 `sync_tool_timeout_seconds` 应为 180；超时后 worker 仍可能随后发布结果，重试前先查目标 |
| `PREVIEW_TOO_LARGE` / SSE 事件超限 | 高分辨率帧超过预览预算；减少 `n` 重试<!-- web-omit -->或经 SMB 看片<!-- /web-omit -->；不据此推断画面，也不因此停止流程 |
| `OUTPUT_EXISTS` / `OUTPUT_CONFLICT` / `INVALID_STORYBOARD` | 独占创建或 storyboard 字段 / 取值不合契约；换唯一命名或按契约速查修正字段。`OUTPUT_CONFLICT` 表示同目标已有活跃任务，轮询该任务而不是重复提交 |
| 客户端打不开 NAS | 检查是否接入该 LAN / VPN；改由服务端核验，并在交付记录写明限制 |
| skill 没出现在 `<available_skills>` | 确认路径、文件名 `SKILL.md`、frontmatter 的 `name` / `description`，且 `permission.skill` 未设 `deny` |

## 红线

- 删除清单未「已确认」就 `submit_assemble`；字幕中间态未经用户确认就定稿；静默删除不确定项。
- 把令牌写进配置、命令行或日志；复用样例项目名、词表、空镜区间或偏移值。
- 覆盖既有成果，或宣称做过实际没做的核听 / 画面审阅。
- 在客户端安装任何操作系统自带工具以外的工具。
- 通过 SSH 或「服务端受控 CLI」执行任何剪辑步骤；终端用户只有 MCP 通道，烧录必须走 `burn_subtitles`。
- 把 `projects` 根下的 SRT 直接传给 `burn_subtitles`；或对 `NAS_UNAVAILABLE` 不作处置就重试同一输出名。
