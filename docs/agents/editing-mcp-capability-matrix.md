# VideoCraft Editing MCP Capability Matrix

Scope: the approved NAS editing workflow, as exposed by the single Streamable HTTP MCP surface. Refreshed 2026-12-06 (baseline reconciliation; no tool-contract change). Updated 2026-11-30 to the remote HTTP tool contract and the `videocraft-edit` workflow requirements. Remote transcription is implemented, verified in development with a real model, and deployed and verified live in the test environment. Hard-subtitle burning is a constrained remote tool as of 2026-11-11; no workflow step requires SSH or a server-side CLI. The 2026-11-21 containerization increment (decision B, ADR-0004) adds pure-additive `pools` / `deployment` / `all_ok` to selfcheck and derives container-mode `core_ok` / `asr.status` from the asr pool's `model_ready`; existing field types/enums, tool signatures, timeouts and error codes are unchanged, and host-mode (compatibility) semantics are unchanged. The 2026-11-30 increment adds the 12th tool `create_review_link` and the signed-link review HTTP face (ADR-0007); no-audio ASR now fails with `TRANSCRIBE_FAILED` and `error_detail` containing `no audio track` (error codes unchanged). The 2026-12-01 multiuser increment (ADR-0008) changes only authentication, ownership and scheduling: the 12 tool signatures, the `oauth: false` static-Bearer shape, URI forms and the error-code set are unchanged; per-user ownership and fair-queue semantics are documented under 「多用户访问」 at the end of this file. The 2026-12-05 pilot-expansion increment (self-service password, login warmup, quota badge) is Web control-plane / account UX only; tool signatures, URI forms and error codes remain unchanged. The 2026-12-09 increments make the `nas://` contract visible in tool schemas and `INVALID_URI` details (no contract change), then add the 13th tool `list_projects()` for read-only discovery of the caller's already-owned project IDs; the other 12 tools keep their signatures, URI forms and error codes. This file is the single source of truth; the plugin copy under `plugin/videocraft/docs/` mirrors it. 当前远程工具共 14 个（上文带日期的 10/11/12/13 工具增量是各自当时基线的历史事实，不是现态数量）。

| Workflow stage | Core capability (local) | Remote HTTP capability | Classification | Evidence / remaining validation |
|---|---|---|---|---|
| Environment, worker and storage health | `selfcheck` | `videocraft_selfcheck`, `storage_probe` | Remote required | `tests/test_remote_tools.py`, live test MCP selfcheck and probe |
| Raw inventory and output baseline | local filesystem tools | `list_directory` | Remote required | `tests/test_remote_tools.py`; live project listing and pagination |
| Media metadata | `probe_media` | `probe_media` | Remote required | protocol contract and live NAS media probe |
| Visual review | `extract_frames` | `extract_frames` | Remote required | live test preview returns 2 frames; test env `[preview]` is tuned to 1 MiB frame / 6 MiB total and the acceptance client raises the SSE event limit to 8 MiB; default 512 KiB is below 2688×1512 fixture frames (adaptive downscale remains a known gap) |
| ASR candidate text and timestamped SRT | `caption_srt` / `tasks.caption` | `transcribe_candidate(video_uri, text_output_uri, srt_output_uri)` async job | Remote required | development handler/schema/worker/recovery tests pass; real faster-whisper inference succeeded in development and live in the test env (14 segments, 25.36 s audio, model small, zh); candidate-only and never mapping approval |
| Confirmed-script subtitle alignment | `strict_subtitles` | `strict_subtitles` | Remote required | existing tests and live per-clip review; output remains `needs_review`; 本次智能剪辑不调用（见工具表与 skill 3.5），属后续能力 |
| Storyboard assembly | `assemble_storyboard` | `submit_assemble` | Remote required | existing storyboard validation, worker publishing and test acceptance; user approval gate is client-side |
| Long-job status and cancellation | local process supervision | `get_job_status`, `cancel_job` | Remote required | existing job/worker tests; ASR must use the same lifecycle |
| Final media inspection | local `probe_media`/ffmpeg | No general remote shell/ffprobe endpoint | Manual client/server action | Verified through approved server CLI or SMB; do not expose arbitrary command execution |
| Black/silence/transition QC | local ffmpeg | No remote shell endpoint | Manual review / documented operational procedure | workflow records must state checks actually performed; not represented as automatic MCP capability |
| Subtitle visual review and merged sidecar | local editor / filesystem | No general project-file read/write endpoint; browser review via signed link (HTTP face, not a tool) | Manual client action | 浏览器形态：经 `create_review_link` 签发的审片链接看片，并在审片页保存字幕修订（总是落所签项目 `output` 根、`-revN`），回对话用该修订烧录；客户端形态仍可经 SMB 项目共享与本地计算的 storyboard 偏移；不猜测偏移 |
| Work records and approval state | client project records | No server tool | Client responsibility | `projects/<project>/mapping.md` and `.scratch/videocraft-workflow/`; approval remains human-controlled |
| TTS generation | `tts_speak`, `tts_batch` | Not exposed | Intentionally excluded | Automatic narration is outside this workflow; raw speaker audio remains authoritative |
| Generic re-encoding | `encode_video` | Not exposed | Intentionally excluded | Arbitrary source/output paths and encoding choices are outside restricted NAS service contract |
| NLE project export | `export_nle` | Not exposed | Intentionally excluded | Writes editor-specific local project files; not required for remote assembly workflow |
| Script-to-storyboard skeleton | `script_to_storyboard_tool` | Not exposed | Intentionally excluded | Client can prepare/inspect the storyboard; remote assembly accepts validated structured storyboard |
| Hard-subtitle burn | `burn_subtitles` (core) | `burn_subtitles(video_uri, srt_uri, output_uri)` async job | Remote required | Fixed `nvenc_1080_final` profile, constrained logical URIs, exclusive publish; no remote shell, no SSH; contract tests in development and a real burn in the test env |

Remote tool inventory (当前共 14 个): the original 13 tools (当时基线) remain unchanged, with the additive 14th tool `confirm_edit_plan`: `videocraft_selfcheck`, `probe_media`, `extract_frames`, `list_directory`, `list_projects`, `storage_probe`, `strict_subtitles`, `transcribe_candidate`, `submit_assemble`, `confirm_edit_plan`, `burn_subtitles`, `create_review_link`, `get_job_status`, `cancel_job`. The original 13-tool-baseline signatures, URI shapes, and error-code behavior are unchanged. Required differences are tracked by workflow stage above, not by local tool equivalence. The test HTTP service was verified live on 2026-11-07 with selfcheck, tools/list, preflight checks, ASR transcription, collision, and cancellation; the 2026-11-11 burn contract is verified separately below.

No "create project directory" tool exists or is needed: write targets create their parent directories at publish time (`mkdir(parents=True)`), and the project directory is determined by the project segment of the URI. Starting a new project only requires a unique project name and a contract-shaped output URI (verified 2026-11-10 against `/opt/videocraft/mcp/videocraft_mcp/tools.py` and `videocraft_core/tasks.py`).

Contract increment deployed 2026-11-09 (development suite 408 PASS, live `accept-remote` 12/12 PASS): `transcribe_candidate` now returns `words` (word / start / end / probability) and `last_word_end` in `job.result`; its input schema and the 10-tool inventory are unchanged, and no third artifact is published. `submit_assemble` shots accept optional `audio_start` (default 0) so audio and video share a source in-point, enabling multiple clips from one take; the shot render fingerprint includes this field. Word-level data lives only in job results and is lost if jobs are purged.

Contract increment deployed 2026-11-11: `burn_subtitles` is registered as the 11th remote tool. It queues a `burn_subtitles` job that runs the existing core `tasks.burn_subtitles` with the fixed `nvenc_1080_final` profile and publishes one uniquely named `.mp4` through `Publisher`; the runner result carries no `srt` key, so no sidecar SRT is published over the source. Input video must be `nas://output/test/<project>/*.mp4`, input SRT must be `.srt` under `output` in the same project (`projects` only in host-compatible mode), and output must be a new `.mp4` under `nas://output/test/<project>/`. This removes the only workflow step that previously required server-side CLI access over SSH. **Containerized deployment constraint (2026-11-21, enforced 2026-12-10):** the encode pool mounts raw (ro) and output (rw) only — no `projects` — so the burn SRT must be under `output`. In container mode a `projects` SRT is now rejected **at submission** with `INVALID_URI` (detail names `nas://output/<ns>/<project>/<file>.srt` and the review-page `-revN.srt` revision); no job is queued and no `NAS_UNAVAILABLE` retry is wasted. Host mode still accepts `projects` SRTs.

Acceptance rule: all remote-required entries must have tested contracts and live test-environment evidence before a workflow is considered ready. Acceptance requires `capabilities.asr.status == "configured"` and fails closed before write actions otherwise. A candidate ASR result never confirms mapping text and never authorizes subtitle publication or assembly.

Deployment口径（决策 B，2026-11-21）：`videocraft_selfcheck` 的 `pools`（逐池 `configured` / `alive` / `workers[].model_ready`）、`deployment`（`host` / `container`）与 `all_ok` 是**纯加法字段**；不存在的字段在旧兼容模式保持缺失。`pools` 不存在 = 宿主兼容模式，顶层 `alive` 为「任一存活」，`core_ok`/`asr.status` 沿用原逻辑；`pools` 存在 = 容器化模式，顶层 `alive` 要求每个已配置池至少一台存活，`core_ok` 由「容器内核心检查（排除 gpu / media_pool）+ asr 池任一 worker 的 `model_ready=true`」推导，`asr.status` 为 `configured` 或 `unavailable`；`asr.detail` 同样取池口径（`reported by asr pool (model_ready=true)` / `no alive asr worker reports model_ready`），不透传 mcp 容器内的宿主模型缓存检测结论（mcp 容器不挂模型目录）。`all_ok` 与 `core_ok` 同值。`submit_*` 在容器化模式按 `KIND_POOL` 取目标 kind 所属池，**只有该池无存活 worker** 时在其响应里新增 `worker_warning=WORKER_UNAVAILABLE`（`ok:true` 不代表健康受理；例如 encode 活 / asr 死时，transcribe 告警而 assemble 不告警）；**selfcheck** 的 `worker_warning` 则是全局 `worker.alive=false`（任一已配置池无存活）时新增。两者都是纯加法新增字段/取值，原有字段类型/枚举、工具签名、超时与错误码均不变，不是契约变更。

## 工具契约速查（单一事实源）

两个流程 skill 都引用本节，不在各自文档里复制参数表；工具契约变更只改这里。

Storyboard 顶层基本合法键：`title`、`size`、`fps`、`shots`；fps 1–60。shot 合法键：`video`、`image`、`card`、`text`、`subtitle`、`audio`、`start`、`duration`、`audio_start`、`section`；同源取段时 start = audio_start。明确禁止猜测字段 `version`、`schema_version`、`width`、`end`、`video_uri`、`subtitles`、`srt`。`list_directory` 使用 limit 1–25（默认 25）。`transcribe_candidate` 输出模板为 `nas://projects/test/<项目>/asr/<名>.txt` 与同目录 `nas://projects/test/<项目>/asr/<名>.srt`。

| 工具 | 入参 | 返回 / 产物 | 关键约束与错误码 |
|---|---|---|---|
| `confirm_edit_plan` | `project`、`storyboard`（结构化 dict）、`note=""`（可选） | `ok`、`confirmed`、`digest` | 服务端先校验 source ACL、项目归属与 storyboard，再计算 canonical SHA-256；`submit_assemble` 缺少同用户 / 同项目 / 同 digest 的确认返回 `CONFIRMATION_REQUIRED`。既有工具签名与 URI 形状保持不变。确认表落 `jobs.db`：`JobStore` 在单个 `BEGIN IMMEDIATE` 事务内完成确认 SELECT → 消费 → 入队，入队失败整体回滚、确认不消费可复用，无跨库崩溃窗口、无补偿写回。`note` 为可选调用方注释，当前不持久化、不参与 digest、不是审计证据。确认记录写入失败（`JobsError` 或未分类存储异常）时返回脱敏的 `INTERNAL_ERROR`，不创建任务；成功仍为 `confirmed=true` 与上述 digest |
| `videocraft_selfcheck` | 无 | `ok`、`core_ok`、`roots`、`worker`、`capabilities`（`nvenc` / `tools` / `subtitle_namespace` / `asr`）；纯加法字段 `all_ok`、`pools`、`deployment`（`host` / `container`），当 `worker.alive=false` 时另加 `worker_warning=WORKER_UNAVAILABLE` | 预检要求 `ok`、`core_ok`、三根 healthy、worker alive、`asr.status=configured`、`subtitle_namespace=test`；容器化模式下 `asr.status` 由 asr 池 `model_ready` 推导，`pools` 逐池列 `configured` / `alive` / `workers[].model_ready`，见上文「Deployment口径」；兼容模式字段与判定不变 |
| `probe_media` | `uri` | `media`（`duration`、`size_bytes`、`streams`、`uri`） | 只读；时长用于算尾部空白 |
| `extract_frames` | `uri`、`n` | 帧预览 | `PREVIEW_TOO_LARGE`（测试环境 1 MiB/帧、6 MiB/总）；普通客户端 SSE 事件上限可能不足；仅辅助判读，拿不到帧不得据此推断画面或停止流程 |
| `list_directory` | `uri`、`limit=25`、`cursor` | 目录项 + 分页 cursor | **URI 不能以 `/` 结尾**（`INVALID_URI: empty/dot/dotdot path segment`）；非 `raw` 根至少要有 `namespace/<项目>` 两级，只到 `nas://output/test` 会以 `INVALID_URI` 拒绝（detail 直接给出正确形状：`nas://raw/<path>` 或项目级 `nas://projects` / `nas://output` 下 `test/<项目>/<path>`）；output 项目目录不存在时返回空 `entries`（**只表示目录为空或尚不存在，不代表不可写，也不是阻塞**）；每页最多 25 项、最多探测 10 个媒体；总目录 >1000 项拒绝 |
| `list_projects` | 无 | `namespace`、`projects`（每项 `name` + `uri`，`uri` = `nas://projects/test/<项目>`） | 只读；多用户模式只返回当前调用者**已认领**的项目（管理员看全部），兼容模式扫 `projects/<namespace>/` 目录；不扫他人目录、不建归属、不返回宿主绝对路径；返回的项目名可直接作为其他工具 URI 的 `<项目>` 段，不必猜；空列表表示尚无已认领项目，开新项目仍走首写认领 |
| `storage_probe` | 无 | raw `write_denied`、projects/output 的 create/read/delete/cleanup | 预检必须全 passed |
| `transcribe_candidate` | `video_uri`、`text_output_uri`、`srt_output_uri` | `job_id` / `state=queued` / `candidate=true`；成功后 `job.result` 含 `text_uri`、`srt_uri`、`model`、`language`、`segments`、`duration`、`seconds`、`words`（词 / start / end / probability）、`last_word_end` | 输入须 `nas://raw/`；两个输出模板 `nas://projects/test/<项目>/asr/<文件名>.txt` 与同目录同名 `.srt`：路径至少 `namespace/<项目>/<文件名>` 三段、首段须为 `test`、两输出父目录必须相同、不带尾部 `/`；**目标目录由服务端落盘时自动创建，无需预建项目或 `asr/` 目录**。`INVALID_URI`（detail 直接给出 `nas://projects/test/<项目>/<文件名>.txt` 与同目录 `.srt` 的正确形状，并提示 namespace 段不可省）只表示上述 URI 结构不合规（层级不足 / namespace 错 / 两输出不同目录 / 后缀错），与目录是否存在无关；`OUTPUT_EXISTS` 不覆盖；`TRANSCRIBE_FAILED`（无音轨素材同样以 `TRANSCRIBE_FAILED` 失败，`error_detail` 含 `no audio track`，错误码集合不变）；结果仅候选，不授权字幕或合成。词级数据只在 `job.result`，任务记录被清理即丢失，不落第三个文件 |
| `strict_subtitles` | `video_uri`、`text`、`output_uri` | `cues`、`warnings`、`needs_review` | 目标须 `nas://projects/test/` 下 `.srt`；服务端已改为入队后同步等待（工具签名、`sync_tool_timeout_seconds` 超时、响应结构、`SUBTITLE_FAILED` / `JOB_CANCELLED` / `TOOL_TIMEOUT` 错误码全部不变），`status` 仍为 `needs_review`；本次智能剪辑范围外（后续） |
| `submit_assemble` | `storyboard`（dict）、`output_uri`、`overwrite=false` | `job_id` / `state=queued` | 顶层 `title` / `size`（固定 `[1920,1080]`）/ `fps`（1–60，成片用 60）/ `shots`；shot 允许 `video`、`image`、`card`、`text`、`subtitle`、`audio`、`start`、`duration`、`audio_start`、`section`。`start` 是画面入点，`audio_start`（默认 0）是音频入点，**同源取段时两者填同值**，`duration` 为该镜头成片时长；`output_uri` 必须 `.mp4`；`OUTPUT_EXISTS` / `INVALID_STORYBOARD` / `TOO_MANY_SHOTS` / `STORYBOARD_TOO_LARGE` |
| `burn_subtitles` | `video_uri`、`srt_uri`、`output_uri` | `job_id` / `state=queued`；成功后 `job.result` 含 `output_uri`、`profile`、`duration`、`size_bytes` | 母版须 `nas://output/test/<项目>/*.mp4`；SRT 须同一项目 `output` 下 `.srt`（`projects` 仅在宿主兼容模式接受；**容器化部署下 encode 池不挂 `projects`，提交 `projects` SRT 立即返回 `INVALID_URI` 且不入队，detail 指向 output 根与审片修订 `-revN.srt`**）；输出须 `nas://output/test/<项目>/<唯一>.mp4`。固定 `nvenc_1080_final` + 音频 copy，不暴露 profile / 样式 / 任意路径；三段 URI 首段均须为 `test` 且项目名一致；固定不覆盖。错误码 `INVALID_URI` / `ASSET_NOT_FOUND` / `OUTPUT_EXISTS` / `OUTPUT_CONFLICT` / `ASSEMBLE_FAILED`（沿用渲染失败码）；提交后轮询 `get_job_status`，`state=succeeded` 且 `stage=publishing` 才算完成 |
| `create_review_link` | `video_uri`、`srt_uri` | `url`、`expires_at`（ISO-8601 UTC），并回显 `video_uri` / `srt_uri` | 两个 URI 必须同一项目（`<namespace>/<项目>`）；视频为该项目的 `output` 下 `.mp4` 或 `raw` 下视频；字幕为该项目的 `projects` 或 `output` 下 `.srt`；不合规 `INVALID_URI`；链接固定 **12 小时**有效；链接不含令牌；链接携带 `scope`，本工具签发 `write`（可在审片页保存字幕修订） |
| `get_job_status` | `job_id` | `job`（`state`、`stage`、`result`、`error_code`、`error_detail`、`attempts`…） | 终态 `succeeded` / `failed` / `cancelled`；合成须 `state=succeeded` 且 `stage=publishing`；`attempts` 为纯加法整数，初始 1，白名单暂态失败在 worker 内最多再试 2 次（固定 30 秒间隔），同一 `job_id`、全程 `running`，`publish_failed` / `interrupted` 不重试 |
| `cancel_job` | `job_id` | `ok` / `state` / `accepted` | queued 任务原子取消且不产生产物 |

### 审片入口（HTTP 面，非 MCP 工具）

`create_review_link` 只负责签发链接；`/review` 是公开静态页，所有校验都在查询签名上，不经过 MCP、也不依赖令牌。

| 路由 | 行为 | 约束与状态码 |
|---|---|---|
| `/review` | 静态外壳页 | 公开，仅承载审片 UI |
| `/review/media` | 只放行所签视频 | 带 Range：单段 **206**、不可满足 **416**；不带 Range：**200** |
| `/review/text` | 返回所签项目内的字幕文本（`.srt` / `.txt`） | 上限 **1 MiB** |
| `/review/srt` | 保存字幕修订 | UTF-8、上限 **1 MiB**、必须可解析为 SRT、独占创建 `-revN`；修订总是写到**所签项目 `output` 根**的 `<原名去 -revN>-revN.srt`（即使所签字幕本身在 `projects` 下），使 ASR 候选可直接修订并烧录；只接受 `scope=write` 的链接，`read` 链接保存返回 **403** |

签名缺失 / 错误 / 过期、越出所签项目、扩展名不符或 `scope` 不足 → **403**；内容不合法或超过 1 MiB → **422**。审片链接固定 **12 小时**有效，且不含令牌。2026-12-13 起链接携带 `scope`（`read` / `write`，`create_review_link` 签发 `write`）；该日之前签发的旧链接按 `read` 验签，只能看片与读字幕，保存字幕 403，最长 12 小时后自然失效。链接中的站点基址取服务端 `[review].site_url`，缺失时按 `[mcp_http]` 的 host/port 推导；经反向代理或 SSH 隧道访问时把对外地址写进该项配置。

连接：`http://192.168.88.4:8000/mcp`，`oauth: false` + 静态 Bearer（令牌只在环境变量中，不进文件、命令行、日志）。命名空间 `test`。客户端经 SMB 顺畅访问 NAS 音视频，不安装任何操作系统自带工具以外的工具。

## 确认门禁（2026-12-11）

`confirm_edit_plan(project, storyboard, note?)` 是第 14 个工具。它校验与合成相同的 storyboard 后记录一次确认；`submit_assemble` 必须消费同一 canonical digest，否则返回 `CONFIRMATION_REQUIRED`。canonical JSON 使用 `sort_keys=True, ensure_ascii=False, separators=(",", ":")`，SHA-256 为小写十六进制。`note` 为可选调用方注释，当前不持久化、不参与 digest、不是审计证据；确认记录写入失败（`JobsError` 或未分类存储异常）时返回脱敏的 `INTERNAL_ERROR`，不创建任务，成功响应不变。确认消费是原子且仅成功入队时消费；入队失败可重试，第二次并发提交被拒。storyboard 合法键为 `title`、`size`、`fps`、`shots` 及 shot 的 `video`、`image`、`card`、`text`、`subtitle`、`audio`、`start`、`duration`、`audio_start`、`section`；`limit` 最大 25，ASR 输出模板为 `nas://projects/test/<项目>/asr/<文件名>.txt` 与同目录 `.srt`，同源取段时 `start` 与 `audio_start` 填同值。

审批 `always` 在 Web 控制面全局降级为 `once`，并审计 plan digest、项目名、镜头数和总时长。

## 多用户访问（ADR-0008，2026-12-01）

浏览器是唯一入口：用户登录 Web 控制面后使用自己的 OpenCode 容器，MCP 面只服务容器内 Agent。工具契约本身不变，下面四节只描述新增的认证、归属、调度与审片代理语义；`multiuser.toml` 缺失时仍是单令牌兼容模式，原有字段与判定不变。

### 多用户认证

| 面 | 凭据 | 语义 |
|---|---|---|
| MCP | 每用户静态 Bearer（管理员签发，库内只存 SHA-256，明文只回显一次） | `oauth: false` 不变；令牌无效 / 已撤销 / 用户被禁用 → **401**；管理员 Token 为 `VIDEOCRAFT_MCP_TOKEN`（兼容模式下即唯一令牌） |
| Web 控制面 | 本地账号密码 → `vc_session` HttpOnly Cookie（SameSite=Lax） | 登录换发 session id（旧 Cookie 立即失效）；用户被禁用后下一次请求即失效 |
| 审片链接 | 查询签名 `exp` + `sig` | `VC_REVIEW_KEY` 是**独立**签名密钥，不再从任何令牌派生；更换密钥即旧链接全部失效；链接不含令牌 |

### 项目与任务归属

- 命名空间仍是唯一共享的 `test`；`raw` 全员只读，不参与认领。
- `projects/test/<项目>` 与 `output/test/<项目>` 按项目归属私有，项目名全局唯一；任何写 URI 的首次提交**原子认领**（并发首写恰好一人成功），此后仅归属者与管理员可读写。
- 跨用户项目一律 **`NOT_FOUND`**（与「项目不存在」不可区分，防枚举）；跨用户任务 **`JOB_NOT_FOUND`**；历史项目 / 任务（无归属记录）归管理员。
- `storage_probe` 仅管理员可用，普通用户返回 **`PERMISSION_DENIED`**；其余 12 个工具的入参、返回与错误码不变，写入类仍受项目归属约束。`list_projects` 对普通用户可用，只列本人已认领项目（防枚举），不返回他人项目。

### 公平队列

每用户默认最多 **1 个活跃 GPU 任务**（`queued` / `running` / `cancelling` 合计），超出 → **`LIMIT_EXCEEDED`**；排队上限默认 4。调度按用户轮转（以该用户最近一个任务的开始时间排序），字幕流水线保持优先。`fair_queue`、`strict_subtitles_priority`、`max_active_jobs_per_user`、`max_queued_jobs_per_user` 均在 `multiuser.toml` 的 `[queue]` 配置；管理员不限配额。任务状态 / 阶段语义与 `get_job_status` 契约不变（合成、烧录须 `state=succeeded` 且 `stage=publishing`）。

### 审片代理

`create_review_link` 签发的链接以 `[review].site_url` 为前缀；多用户部署下该项指向 Web 控制面 origin，浏览器只访问控制面：`/review`、`/review/media`、`/review/text`、`/review/srt` 全部由控制面**同源**转发（无 Cookie 认证，凭签名）。`/review/media` 的 403 / 206 / 416、`/review/text` 与 `/review/srt` 的 403 / 422 语义不变；链接仍 12 小时有效。新增第 14 个工具 `confirm_edit_plan`；既有 13 个工具的签名、URI 形状与错误码集合不变（其中 `list_projects` 为只读）。

### 特权与门禁

`submit_assemble` 在 OpenCode UI 中为 `allow`，但 MCP 侧要求先调用 `confirm_edit_plan`；`confirm_edit_plan` 为 `ask`，`burn_subtitles` 保持 `ask`。这是 **MCP 确认门禁 + UI 审计，不是项目归属替代**——MCP 侧真正的越权防线仍是每用户令牌加项目 / 任务归属。用户管理（建用户、禁用、签发与吊销令牌、改配额、取消与重排任务）只经服务端管理员 CLI，MCP 面不暴露任何管理接口。


