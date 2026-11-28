# dsh-gemini-workflow

> 面向 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（DSH）的多模型**四阶段编队工作流**插件：在会话内对齐需求、锁定 DAG 计划，再经隔离执行、独立审查、报告暂存与人工写回交付。模型负责生成计划与产物，宿主负责预算、路径围栏、审查闸门与审计。

![version](https://img.shields.io/badge/version-2.0.6-blue)
![dsh](https://img.shields.io/badge/DSH-%E2%89%A50.2.2--rc.5%20%3C0.3.0-green)
![node](https://img.shields.io/badge/node-%E2%89%A520-yellowgreen)
![license](https://img.shields.io/badge/license-MIT-lightgrey)

---

## 为什么需要它

让多个模型分工完成一件复杂的科研 / 工程任务时，最常见的失控点是：模型顺手改坏了业务源码、高级模型被反复调用烧掉额度、产物没经审查就写回、以及预算悄悄超支。本插件把这些约束做成**宿主侧硬门禁**，而不是依赖模型自觉：

- **计划锁定**：DAG、输入 / 输出白名单、报告路径在 Stage 1 以 SHA256 指纹锁定，执行期不可篡改。
- **隔离执行**：Stage 2 产物只写入 run 隔离区，业务文件与最终报告只能由 Owner 人工确认写回。
- **独立审查**：Stage 3 由独立角色核对产物与原始目标，`PASS` 才解锁 Stage 4。
- **预算硬门禁**：run 级与 task 级双层预算，超限即停并留审计。
- **模型额度保护**（2.0.4）：高成本模型族保留给规划阶段，执行 / 审查 / 报告不再误用。
- **可审计**：每个 run 有事件账本、模型审计与审查闸门文件，全程可回放。

## 四阶段流水线

```mermaid
flowchart TD
  U[用户目标与约束] --> S1[Stage 1 计划与白名单锁定]
  S1 --> L[plan.json + manifest.json + ToolGuard]
  L --> S2[Stage 2 隔离 DAG 执行]
  S2 --> E[EXECUTED：任务产物与测试证据]
  E --> S3[Stage 3 独立审查]
  S3 -->|BLOCK| R[按 taskIds 定向修复或复审]
  R --> S2
  S3 -->|PASS| G[review_gate.json / REVIEW_PASSED]
  G --> S4[Stage 4 报告生成与暂存]
  S4 --> P[控制台预览产物与报告]
  P --> A[Owner 人工确认 formation_apply]
  A --> C[formation_close 解锁]
  S2 -. 事件 .-> BB[ledger.jsonl / SSE / 黑板 / 预算]
  S3 -. 事件 .-> BB
```

`plan.enabledStages` 支持 `[1,2,3,4]`、`[2,3]`、`[4]`、`[1,2]` 等模块化组合，控制台映射为「全流程」「执行与审查」「仅报告」等模式。恢复时复用已完成且输入未变化的节点，不清零累计预算。

## 安装

要求 DSH `>=0.2.2-rc.5 <0.3.0`、Node.js `>=20`。

1. 打包：`npm pack`（得到 `dsh-gemini-workflow-<version>.tgz`）。
2. 在 DSH Desktop 的**插件管理器**安装该本地 `.tgz` 并启用；或执行 `dsh plugin --profile desktop add <tgz 路径>`。
3. **完整退出并重新打开 DSH**（替换已装包需要重启才能加载新代码代次，仅刷新网页不够）。
4. 打开会话的「编队控制台 → 渠道与模型」，核对八个角色的渠道与模型。

## 快速开始

1. 在项目会话加载 `formation-pipeline` 技能，与用户确认目标、拆分、产物路径与写回白名单。
2. 调用 `formation_plan_lock` 锁定计划（返回 `runId`、`planHash`）。
3. 从控制台或 `formation_run` 推进 Stage 2；`formation_review` 触发独立审查。
4. 审查 `PASS` 后由 Stage 4 生成报告暂存版本，控制台预览、Owner 确认后 `formation_apply` 写回。
5. `formation_close` 归档并释放工作区锁。

> 模型不会自动把产物或报告写入业务目录；最终写回始终是控制台中的显式人工操作。

## 核心机制

### 硬权限门禁

- **ToolGuard**：活动编队期间拦截越权的文件写入与 Shell / 终端 / 任意代码工具；`.formation/` 内部状态对模型只读隔离。
- **写回闸门**：`formation_apply` 默认 `dryRun=true`，正式写回需 `confirmApply=true` 与当前预览令牌；业务目标须命中 `allowedApplyTargets`，报告目标须命中 `allowedReportOutputs`，写前自动备份。
- **锁定测试**：Stage 2 只能用计划内 `testId` 触发测试，执行器仅接受 `python` / `pytest`，不允许任意 Shell 或网络工具。

### 模型额度保护（2.0.4）

新 run 的 **Stage 2–4 禁用 Astra 与 Opus 模型族**（无论是否担任本轮 planner），二者仍可用于 Stage 1 规划；普通聊天不受编队规则影响。Sol 等其他模型可在多个阶段复用——例如 Sol 规划后仍可由**独立审查角色**用 Sol 复核。旧 run 保留锁定时的原 planner 模型语义。命中保护时返回 `EPLANNERLOCKED` 并写入模型审计。

### 规划 agent 兼任监视（2.0.4）

`formation_plan_lock` 默认 `lockPlannerAgent: true`、`supervisorMode: "independent"`（独立 supervisor）。若用户在规划阶段同意兼任、且当前会话使用非受保护模型，可设 `lockPlannerAgent: false`、`supervisorMode: "planner"`，把**实际调用锁计划的原生规划 agent** 绑定为本 run 的监视者。该选项只接受真实规划会话的工具入口，不接受 HTTP 自报身份。

绑定后，原规划 agent 用 `formation_supervise` 做**锁内调度**：

| `action` | 行为 |
| --- | --- |
| `inspect` | 查询运行状态、原生预算与最近监视证据。 |
| `pause` | 请求在下一次 Stage 2 原生模型请求前暂停；已发出的请求可完成。边跑边看请用后台执行。 |
| `extend` | 指定 `taskId`，有新进展时为软轮次上限节点延展轮次，不提高硬预算。 |
| `unblock` | 指定 `taskId` 与 `instruction`，为可恢复暂停给出锁内指令。 |
| `resume` | 后台续跑已暂停的 Stage 2，已完成且未变化的节点不重跑。 |

兼任**不冻结根会话**、不另派模型替原 planner 决策，也不能改写计划、变更角色路由或打开审查闸门。

### 分层预算

| 档位 | 节点上限 | 并发 | 调用上限 | 单次输入 | 累计输入 | 单次输出预留（token） | 累计输出预留（token） | 轮次上限 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| `compact` | 12 | 2 | 16 | 128 KiB | 1 MiB | 4,096 | 65,536 | 12 |
| `standard` | 12 | 4 | 40 | 256 KiB | 4 MiB | 8,192 | 327,680 | 25 |
| `heavy` | 16 | 4 | 80 | 512 KiB | 12 MiB | 12,288 | 983,040 | 50 |
| `intensive` | 24 | 6 | 140 | 768 KiB | 24 MiB | 16,384 | 2,293,760 | 80 |

档位默认累计输出预留等于调用上限乘以单次输出预留；这是宿主预算，不是账单或供应商配额。累计输入独立计量，连续大请求仍可能提前达到输入上限。显式预算覆盖仍然有效；已锁定的 run 不会自动更换预算。

run 级超限记 `run-hard-limit`，task 级超限记 `task-hard-limit`；软轮次上限暂停任务，由 supervisor 在档位硬上限内决定是否扩容。运行时限制与初始计划哈希分离，恢复不重置累计用量。

## 配置

### 渠道与默认角色路由

| 角色 | 默认渠道 | 默认模型 |
| --- | --- | --- |
| `plan` | `dsh-native` | `antigravity/claude-opus-5-5` |
| `code` / `write` / `research` / `figure` | `dsh-native` | `paratera/DeepSeek-V4.1-Flash-1017` |
| `review` | `dsh-native` | `chatgpt/gpt-6.2-sol` |
| `report` | `dsh-native` | `antigravity/gemini-4-neon` |
| `supervisor` | `dsh-native` | `qwen-token-plan-cn/glm-5.3` |

渠道支持 `dsh-native`（复用 DSH 模型目录）、OpenAI 兼容 API（如 `paratera`）、本机 Codex CLI 与自定义渠道。优先级：单次运行覆盖 > Cordis `models` > `settings.json` > 默认值。计划可声明 `tier` 与受档位约束的 `limits`，但不能指定 `provider` / `model`。

设置默认存于 `~/.dsh/gemini-workflow/settings.json`（可用 `DSH_GEMINI_WORKFLOW_DATA` 等改目录）。密钥仅本地保存，界面返回遮蔽值，不进入计划、提示词或模型审计。

### 主要 Config

| Config | 默认 | 说明 |
| --- | --- | --- |
| `enableSandbox` | `true` | 启用 Stage 2 多轮隔离执行 |
| `nativeSessions` | `true` | 使用原生 DSH 子会话 |
| `registerSkills` | `true` | 注册内置技能 |
| `injectGlobalRules` | `false` | 注入全局规则 |
| `claudeTurnGuard` | `false` | 启用 Claude 单轮步数限制 |
| `models` | `{}` | 按角色覆盖模型或别名 |

## 目录结构

```text
lib/                 构建后的宿主与客户端入口
src/host/            Cordis 插件入口、formation_* 工具、ToolGuard、原生子会话、HTTP/SSE
src/core/            模型路由与额度保护、分层预算、运行事件账本
src/client/          Shadow DOM「编队控制台」
mcp/                 编队服务、DAG 调度、审查、报告、写回、沙箱与渠道适配
skills/ agents/      内置技能与受限子代理
hooks/ rules/        可选钩子与全局规则
test/                单元 / DSH 接口 / 端到端测试
```

运行期数据位于工作区 `.formation/`：`manifest.json`、`plan.json`、`state.json`、`model_audit.jsonl`、`ledger.jsonl`、`review_gate.json`、`tasks/`、`reports/`、`backups/`，均由宿主维护，ToolGuard 禁止模型直接读写。

## 开发与测试

需要 Node.js `>=20` 与现有 Python / pytest 运行时：

```bash
npm run build        # 重建 lib/client.js
npm run test:unit    # 单元测试
npm run test:mcp     # MCP / 编队核心测试
npm run test:dsh     # DSH 接口测试
npm run test:e2e     # 原生编队与控制台端到端
npm run verify       # build + 全量测试
```

Windows 无法创建符号链接时，相关安全夹具仅在真实 `EPERM` 能力缺失下跳过，其余序列化与路径检查照常执行。

## 版本历史

| 版本 | 变更 |
| --- | --- |
| **2.0.6** | 调整四档累计输入预算；默认累计输出预留覆盖档位标称调用数，保留原有单次上限。 |
| **2.0.5** | 修复控制台「主控监视模型 / 档位 / 模块化 Stage」下拉框保存后回退默认值的问题：这些控件用 `data-bind` 渲染却按 `id` 绑定监听器，导致 change 从未生效；改为与其它角色一致的 `data-bind` 绑定，并补充回归测试。 |
| **2.0.4** | 模型额度保护与规划 agent 锁拆分为独立策略：Stage 2–4 保留 Astra / Opus；新增 `lockPlannerAgent` / `supervisorMode` 与 `formation_supervise`，支持原规划 agent 锁内兼任监视（暂停 / 续跑 / 延展 / 解阻），不改已锁 DAG。 |
| **2.0.3** | 修复 Stage 2 预算误判（零调用即 `task-hard-limit`）与恢复后 `maxTokens` 回落到适配器默认值导致的 `EOUTPUTCAP`；原生子代理按角色收敛可见工具；预算暂停记录触发指标。 |
| **2.0.2** | 移除锁计划后冻结根会话的 `agent/pre-step` planner-lock 钩子，保留执行角色的模型绑定校验。 |
| **2.0.1** | `llm/stream` 处理器改为异步生成器；原生子代理命名改为 `fmt-<12hex>` 以符合 DSH 命名规则。 |
| **2.0.0** | 四阶段核心、锁定测试、运行账本与 DSH 模拟宿主测试的开发实现。 |

## 许可

[MIT](./LICENSE)