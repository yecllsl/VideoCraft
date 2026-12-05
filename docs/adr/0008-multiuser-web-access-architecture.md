# ADR-0008：多用户网页访问采用独立控制面、每用户 OpenCode 容器与模型网关

- **日期：** 2026-12-01
- **状态：** 已接受（用户 2026-12-01 批准完整设计，G1 收尾）
- **关联：** ADR-0001（认证适用范围）、ADR-0004（GPU worker 池拓扑不变，harness 层新增容器）、ADR-0005（MCP 仍是唯一 MCP 协议入口）、ADR-0006（取代其多用户 rootless 容器最终定案）、ADR-0007（审片入口改由统一 Web 入口代理，签名密钥改为服务端秘密）
- **设计正文：** 服务端开发 checkout `/root/projects/videocraft/docs/superpowers/specs/2026-12-01-multiuser-web-access-design.md`
- **Spec：** `.scratch/videocraft-multiuser-web-access/01-multiuser-web-access-spec.md`

## 背景

现有浏览器形态是单实例 `opencode serve` + 共享密码 + 全局 MCP 令牌，无法满足 5–10 名用户同时使用时的身份、项目、任务和模型凭据隔离。用户要求浏览器是唯一客户端入口，服务端保留标准 MCP，Agent 不能破坏宿主；每用户可配置 OpenAI 兼容模型，素材继续走共享 `raw`，`projects` / `output` 私有，GPU 任务公平排队。

ADR-0006 早期曾把多用户载体定为每用户 rootless 容器。本次重新评估后，一期目标是“无 shell、无插件、仅 MCP”的受限 OpenCode V2，而不是任意代码执行沙箱；rootless 的运维成本与当前威胁模型不匹配。

## 决策

1. **路线 B：标准 MCP 工具面与 Web/Agent 控制面分离。** MCP 保持 12 个工具签名、URI 形状、错误码和 worker 执行契约；Web 控制面负责登录、模型配置、用户路由和审片代理。
2. **每用户一个 OpenCode V2 容器。** 一期由 rootful Docker daemon 托管，但容器进程非 root、只读根文件系统、无 capability、无 NAS/GPU/Docker socket、无直接公网出口。rootless / user namespace 作为后续加固选项。
3. **统一登录，复用 OpenCode Web UI。** 浏览器只访问 Web 控制面；控制面按用户代理到对应容器，并同 origin 代理 `/review*` 到 MCP 审片面。反向代理默认拒绝，只放行 Web UI 必需路径。
4. **本地账号 + 每用户静态 Bearer Token。** Web 控制面使用 Cookie 会话；每用户 OpenCode 容器注入独立 MCP Token。一期不实现 OAuth 授权服务器；公网或第三方标准客户端接入时重新评估 ADR-0001。
5. **模型网关。** OpenCode 不直接持有上游 key；网关加密保存配置、执行公网 HTTPS/SSRF 校验，并对 Chat Completions 或 Responses 做同协议透传，不做跨协议翻译。
6. **共享 `test` namespace，项目级授权。** `raw` 全员共享只读；`projects/test/<project>` 与 `output/test/<project>` 通过 `(namespace, project) -> owner_user_id` 归属表私有化，项目名全局唯一。
7. **任务归属与公平队列。** `jobs.owner_id` 记录所有者；默认每用户最多 1 个活跃 GPU 任务，规则可配置。`ask` 审批是 OpenCode UI 门禁，不是 MCP 安全边界。
8. **容器监督器。** 只有监督器持有 Docker socket；控制面只能按 user_id/profile 请求生命周期操作，不能创建任意容器。监督器独立校验 label、资源和模板。
9. **硬安全地板。** 普通策略不能开启 shell、用户插件、NAS/GPU/Docker socket 挂载或 OpenCode 直接公网出口；突破地板必须修改监督器模板和代码并重新评审。
10. **管理一期使用 CLI/配置文件。** 用户、策略、配额、容器和任务运维不提供网页管理台。

## 被否方案

- **在 MCP 进程中直接做网页聊天**：进程边界和 harness 耦合过强，Web 故障会拖累工具面。
- **引入现成多用户 Harness 平台**：难以保证不暴露 shell、文件或平台工具，且与不绑定特定 harness 的目标冲突。
- **每用户 rootless 容器或微 VM**：隔离更强，但一期运行时不执行不可信代码，当前 5–10 人规模下成本收益不匹配；保留为后续升级路径。
- **OpenCode 直接访问用户上游 endpoint**：无法可靠执行 SSRF 策略，且上游 key 会进入 Agent 容器。
- **每用户独立 namespace**：会改变现有 URI、工具契约和 worker 路径，收益不如项目级归属直接。

## 后果

- ADR-0006 的“每用户 rootless 容器”多用户最终定案被本 ADR 取代；其 Phase 1 spike 历史结论仍保留。
- ADR-0004 的 GPU worker 四容器拓扑不变；本 ADR 新增的是 harness/控制面容器，不改变 encode/asr 池边界。
- ADR-0001 的 OAuth 前置继续适用于插件分发、外部标准客户端和公网场景；本 ADR 的局域网 Web 控制面使用内部静态 Bearer，不触发该前置。
- ADR-0007 的审片路由仍由 MCP 提供，但浏览器统一经 Web 控制面代理；签名密钥从全局 MCP Token 派生改为服务端独立秘密。
- 新增控制数据库、容器监督器、模型网关和每用户 OpenCode 数据卷，运维面扩大；通过固定模板、CLI 和默认拒绝策略控制。
-  compromised OpenCode 仍可在用户配额内调用 MCP；项目/任务 ACL、配额和容器隔离是安全边界，`ask` 不是抗篡改门禁。
- **2026-12-05 增补：** 试点扩量引入的「登录预热」「自助改密」「配额徽标」均属 Web 控制面认证/生命周期行为：沿用 Cookie 会话与既有 `[containers]`/`[queue]` 配置，不改 MCP 12 工具签名、URI 或错误码，不改变每用户容器隔离地板，也不触发 ADR-0001 的 OAuth 前置。
- 任何公网暴露前必须重新评估本 ADR、ADR-0001、ADR-0004、ADR-0006 和 ADR-0007。
