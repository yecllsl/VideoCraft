# ADR-0005：MCP 入口收敛为唯一 Streamable HTTP，移除 stdio 与多 harness 注册薄壳

- **日期：** 2026-11-23
- **状态：** 已接受（用户 2026-11-23 G1 第一轮 5/5 批准）
- **关联：** ADR-0001（认证一期静态 Bearer 语义不变）；ADR-0004（compose 四容器拓扑不变，仅简化 mcp 容器 command）；`.scratch/videocraft-http-only/`（spec + tickets，本地 tracker 语义）。spec 的 G1 签核通过前，涉及本 ADR 决策的改动须先回本 ADR，不得只改 spec。

## 背景

服务端长期并存两个 MCP 入口：stdio 形式（12 个本地工具，供各类 agent harness 以本地命令注册）与 Streamable HTTP（11 个远程工具，供局域网客户端使用）。同一个项目名 `videocraft` 指向工具集不同的两个服务，契约矩阵被迫维护双列对比，运维与客户端排障时都要先判断「连的是哪个」。为让 stdio 入口在 Codex / Claude Code / OpenCode / TRAE / CodeBuddy 等 harness 可用，仓库根与 `mcp/` 下积累了多份注册薄壳与全局片段。实际工作流已全部走 HTTP；stdio 入口与这些注册薄壳没有存活价值。

## 决策

**MCP 对外只保留 Streamable HTTP 一种入口。** 删除 stdio server 模块、启动 shim、CLI 的 `--transport` 双模参数（保留 `mcp` 子命令作为唯一 HTTP 启动入口）、stdio 专属集成测试，以及服务端仓库内全部 harness 注册薄壳；同时删除客户端用户级那条指向 stdio shim 的禁用条目。远程 11 工具的工具签名、超时、错误码、字段与 NAS URI 约束不变；`videocraft_core` 底层能力层与 worker 池拓扑不变；静态 Bearer 认证语义（ADR-0001）不变。

## 被否方案

- **保留 stdio 但改名为 `videocraft-local` 以消除混淆**：两个入口的工具集差异仍在，契约矩阵双列与多 harness 注册薄壳的维护成本全部保留，只是把「混淆」改成「命名区分」，没有消除根因。
- **只删 harness 注册薄壳、保留 stdio 入口**：没有客户端能注册使用，留下无法触达的死代码与测试，与单一入口目标矛盾。

## 后果

- 本地不再能通过 stdio 直连服务端做开发验证；开发环境的验证也走 HTTP（`mcp` 子命令或 compose 的 mcp 容器），与测试环境入口形态一致。
- 服务端 AGENTS.md 的 harness 注册章节、能力矩阵的「Local stdio / core capability」对比列、GLOSSARY 的「所有 harness」措辞、插件随包副本须同步收敛；`pyproject.toml` 与 AGENTS.md 中「harness-agnostic」的项目定位保留（指 skills 与文档面向任意 agent，不是 MCP 传输兼容）。
- 遗留 systemd 单元 `videocraft-mcp.service` 与 compose 的 mcp command 都含 `--transport streamable-http`，随 CLI 参数删除一并简化；测试环境已切 compose（ADR-0004），该 systemd 单元当前 disabled，本次只改仓库模板，不动宿主单元状态。
- 已知天花板（ponytail）：HTTP-only 后「本地无 stdio」只能靠静态 grep 与 `tools/list` 验证，不再有 stdio 回归用例；若未来确需本地入口，须重新立项并采用独立命名，不得复用 `videocraft` 这个名字。
