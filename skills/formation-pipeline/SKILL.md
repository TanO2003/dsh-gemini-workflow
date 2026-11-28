---
name: formation-pipeline
description: 通过 Gemini Workflow 规划、锁定并推进多模型科研编队，使用独立审查、产物预览和白名单合并完成交付。
---

# 四阶段硬权限多模型编队规程（DSH 版）

计划与产物由 `dsh-gemini-workflow` 宿主校验。原生 DSH 文件工具使用 `ToolGuard` 检查写入路径。编队活动时，模型的 Shell、终端和任意代码工具暂停。

## 阶段流转与硬门禁

```text
[Stage 1A: 需求对齐（仅需摸底已有大文件时派 `formation_scout`；严禁在对话里派子代理代干活）]
  0) 按需摸底：仅当涉及拆 docx/抽批注、翻代码库、查实验输出或外部检索时，主会话第 1 次调用派发 `formation_scout` 子代理（ToolGuard 硬锁：仅可写 _work/）落盘 `_work/scout_brief_<tag>.md`（<= 200 行 / 16 KB）并立刻结束本轮坐等回报；若任务从零新建、需求已清晰，无需派 `formation_scout`。严禁派任何子代理直接写业务代码或生成最终交付物。
     （开启可选的 `claudeTurnGuard` 后，默认第 4 步提示收尾，第 5 步限文字回复，第 6 步结束循环。）
  1) 需求对齐：主会话与用户简明确认任务目标、拆分步骤、产出路径与关键口径/假设
    -> 未经用户确认一律不锁计划
    -> 外部文献/网页检索在 Stage 1 完成并落盘到 _work/。`formation_scout` 使用只读文件工具与受限的写入工具。
          │
          ▼
[Stage 1B: 锁定规划（常态化中文命名 + 锁完即停）]
  用户确认后，主会话调用 formation_plan_lock
    -> plan.name 必须使用清晰可读的中文任务名（如“商飞1124报告修订与排队建模”），禁止仅用英文缩写或代号
    -> 严格校验 JSON DAG 计划 + 输入/输出白名单 + 报告路径白名单（workspaceRoot 省略时自动取当前会话工作区）
    -> 【锁前必做】按下方「规划模型：估算并选择档位」估算工作量，向用户说明建议档位及理由；锁计划时显式填写 tier、tierReason、workloadEstimate。
    -> 按所选档位拆节点、控制输入和产物大小。锁计划时会预检工作区输入；大文档先用 docx_index.py 转薄索引或切片，不整份塞进 inputs。
    -> 职责解耦与防连坐：Stage 2 专注代码、数据计算、绘图脚本与 Word 排版脚本，正式中文报告正文默认留到 Stage 4 撰写；若确需 Stage 2 产初稿，严禁把 `code` 排版脚本挂在 `write` 节点下游（脚本应通过 CLI 参数读取文本），防止改两行文字导致下游代码节点连坐重跑
    -> 写入 .formation/runs/<runId>/plan.json 与 .formation/active_run.json (stage=PLANNED)
    -> DSH `ToolGuard` 立即激活：锁定业务源码与最终报告路径，拦截 write/edit/apply_patch/str_replace_editor/bash/pwsh/terminal/run_code 越权写入
    -> 【强制锁完即停】：锁完计划后默认必须停手，不自行调 formation_run / formation_review，也不再派任何子代理；
       提示用户打开当前会话「编队控制台」标签页推进 Stage 2 与 Stage 3。
          │
          ▼
[Stage 2: 隔离执行]
  在 Formation Console 点击「启动 Stage 2 执行」
    -> 路由按「渠道与模型」配置执行。模型返回结构化产物，由 DSH 宿主校验并落盘。
    -> 并发遵守所选档位上限，产物仅写 .formation/runs/<runId>/tasks/<id>/；内置 Python AST 语法与中文硬红线零 token 前置快检
    -> 暂停后可从已完成节点继续执行。
    -> 全部完成 -> stage=EXECUTED
          │
          ▼
[Stage 3: 独立 Review 与自动修复闭环（含实时进度条与零 Token 预检）]
  0) 若 Stage 2 产出了 Visio JSON / 绘图脚本需要渲染成 PNG 审图：
     在面板点击「导出到 _work/preview」，由用户在本机渲染 PNG，再交给支持审图的 Codex CLI 渠道。
  1) 在面板点击「触发独立 Review」（支持 `dsh-native` 内置模型、OpenAI 兼容 API 或本机 Codex CLI 只读沙箱）
    -> 服务端自动对隔离区中文文稿跑零 token 硬红线预检（破折号/防御词/无编号引用）并打包审查材料（禁止主会话通过命令行访问 .formation/）
    -> 输出结构化 JSON：{ verdict: "PASS" | "BLOCK", blocking_issues（含 taskIds / kind）, non_blocking, evidence, summary }
    -> 若 BLOCK：保持闸门关闭，面板主按钮切换为「自动修复并复审」，自动按 taskIds/文件归属拆单并接续沙箱成果增量修复、刷新上游输入后自动复审（每 run 最多 3 次修复）
    -> 若 PASS 且产物哈希与 state.json 完全一致：写入 review_gate.json，stage=REVIEW_PASSED
          │
          ▼
[Stage 4: 切报告模型撰写 / 质检 / 合并交付（全部验收后再解锁）]
  0) 强制入口：审查通过后可切回或新开一条高性价比报告模型（如 DSH 内 Gemini / DeepSeek）对话轻装接手。
  1) 核验状态与写报告：先调 formation_status 核验 REVIEW_PASSED 与白名单，再派发 `formation_reporter` 子代理（ToolGuard 硬锁为只读与写报告工具，无 bash/pwsh）或在主会话写稿
     - 派发时必须在 Prompt 中显式提供 runId、隔离区产物完整相对路径（.formation/runs/<runId>/tasks/...）与 allowedReportOutputs 白名单；所有中间脚本/JSON 放 _work/
     - `ToolGuard` 核验 review_gate.json 的 status==REVIEW_PASSED 与哈希一致性后，仅放行 plan.json 中声明的 allowedReportOutputs 与 _work/
     - 按 speak-human + brief.md + cn-academic-docx 成稿。需要运行 Python/Visio 脚本时，在 _work/ 准备输入，由用户从本机执行并提供结果。
  2) 先在活动锁内完成质检与合并（质检失败保留活动锁，绝不提前关闭）：
     - 中文稿：python "{{PLUGIN_SKILLS_DIR}}/speak-human/lint_text.py" ...
     - Word：probe_template.py / 生成脚本 / lint_docx.py
     - 框图/数据图：visio-figure/build.ps1 + measure.py / matplotlib 绘图脚本 + read_image 审图
     - 如需将已审代码或产物合并，先调用 formation_apply 试跑，获得用户确认后传入 dryRun=false 和 confirmApply=true。
  3) 最后解锁收尾：确认最终报告路径、质检结果与业务代码合并全部通过后，最后一步才调用 formation_close(runId) 归档 active_run.json 并恢复工作区常态权限。
```

## 规划模型：估算并选择档位

**每次锁计划前都要估算，即使任务看起来很简单。** 不按任务标题、文件数或控制台默认值直接选档：一个节点也可能需要多次读文件、调用工具、验证与重试。

1. **逐节点估算，再汇总。** 估计节点数、最重单节点的请求轮次、整轮请求次数、最大单次与累计输入字节，以及最大单产物和单节点总产物大小。输入按 UTF‑8 字节估计，把指令、工作区输入、依赖产物和原生执行后续请求反复带入的上下文算进去。请求数包括工具使用后的下一次模型请求、验证与可能的重试，不等于节点数。给这些估算留出余量，尤其是循环或输入大小不确定时。
2. **选能留出余量的最小档。** 用下表逐项对照。累计输出预留按「预计请求数 × 该档单次输出预留」估算，不按预计实际生成的字数算；单次请求也必须能在该档输出上限内完成。若任一维度已接近或超过上限，就升档，或先切薄输入、缩小节点的输入产出范围后重估。最高档仍放不下时，先和用户确认如何分批，不要省略档位来绕开限制。
3. **说明理由并写入计划。** 锁前给用户一句话说明建议档位和决定它的主要预算；在 `plan` 明写 `tier`、`tierReason` 和 `workloadEstimate`。估算可以用扁平对象，例如 `{"nodes":3,"estimatedCalls":21,"maxRoundsPerTask":9,"maxInputBytesPerCall":100000,"estimatedTotalInputBytes":1250000,"estimatedTotalReservedOutputTokens":172032}`。这组估算适合 `standard`，因为调用数和累计输入已超过 `compact`。估算是规划依据，不会自动提高服务端限额，也不应由 planner 自行填写 `limits` 来补差。

| 档位 | 节点 | 单节点初始轮次 | 整轮调用 | 单次 / 累计输入 | 单次 / 累计输出预留（token） | 单产物 / 单节点产物总量 |
| --- | ---: | ---: | ---: | --- | --- | --- |
| `compact` | 12 | 12 | 16 | 128 KiB / 1 MiB | 4,096 / 65,536 | 128 KiB / 256 KiB |
| `standard` | 12 | 25 | 40 | 256 KiB / 4 MiB | 8,192 / 327,680 | 128 KiB / 256 KiB |
| `heavy` | 16 | 50 | 80 | 512 KiB / 12 MiB | 12,288 / 983,040 | 256 KiB / 512 KiB |
| `intensive` | 24 | 80 | 140 | 768 KiB / 24 MiB | 16,384 / 2,293,760 | 512 KiB / 1 MiB |

## 工具速查

- `formation_plan_lock({ workspaceRoot?, userGoal, plan, allowedReportOutputs?, allowedApplyTargets?, specPath?, lockPlannerAgent?, supervisorMode? })`
  - 校验并锁定计划，返回 `runId`、`planHash` 与隔离目录路径；务必传入 `userGoal`（用户初始需求原文），Stage 3 独立审查会直接对照 `USER_GOAL` 核验产出是否对齐初始要求。
  - 新 run 的 Stage 2–4 保留 Astra / Opus 的额度（即使不是本次 planner 也不调用）；Sol 等其他模型可以在多个阶段复用，普通聊天不受此规则限制。
  - 默认 `lockPlannerAgent: true, supervisorMode: "independent"`。只有用户在规划阶段明确同意，且当前模型不受保护，才同时设置 `lockPlannerAgent: false, supervisorMode: "planner"`，绑定实际调用计划锁的原生规划 agent。该模式不冻结会话，也不改变计划哈希、DAG 或权限白名单。
  - Planner 提交的 `plan` 结构：`{ version: 1, name, tier, tierReason, workloadEstimate, tasks: [{ id, role: "code"|"write"|"research"|"figure"|"review", instruction, dependsOn?, inputs?: [{ from: "workspace"|"task", path, task? }], outputs: [{ path, format?: "text"|"json"|"python"|"svg", mustContain?: [...] }] }] }`。
  - `plan` 不得写入 `provider`、`model`、`script`；选档用 `tier`，planner 不自行覆盖 `limits`。
- `formation_run({ workspaceRoot?, runId, async? })`
  - 执行已锁定的 DAG 任务图，返回精简摘要（<= 2000 字符）、节点状态与隔离区产物路径。
- `formation_resume({ workspaceRoot?, runId, repairTasks?, autoRoute?, autoReview?, maxAutoRounds? })`
  - 校验 `plan + roles + limits` 指纹和已完成节点产物哈希，跳过未变化节点继续执行或自动路由修复，不清零预算。
- `formation_supervise({ workspaceRoot?, runId, action?, taskId?, reason?, instruction? })`
  - 仅当规划时显式选了 `supervisorMode: "planner"`，原规划 agent 才能调用。`inspect` 看状态与原生预算；`pause` 在下一次原生请求前暂停；`extend` 为有新进展的软限额节点延展；`unblock` 向暂停节点提交锁内指令；`resume` 后台续跑。需要边运行边监视时，从控制台或经用户授权用 `async: true` 启动 Stage 2。不能改任务图、硬预算、白名单或审查结果。
- `formation_review({ workspaceRoot?, runId, focus?, images?, reasoningEffort? })`
  - 按「渠道与模型」中配置的 `review` 路由（支持 `dsh-native`、OpenAI 兼容 API 或本机 Codex CLI 只读沙箱）审查该 `runId` 的所有产物，写入 `review_gate.json`。
- `formation_status({ workspaceRoot?, runId? })`
  - 查询当前激活或指定 `runId` 的阶段、预算、节点状态与闸门状态。
- `formation_apply({ workspaceRoot?, runId, mappings: [{ taskId, outputPath, targetPath }], dryRun?, confirmApply?, previewToWork? })`
  - 仅在 `REVIEW_PASSED` 后允许把隔离区产物复制到 `allowedApplyTargets` 白名单内的业务路径（写前自动备份）；设 `previewToWork=true` 可在 `EXECUTED` / `REVIEW_BLOCKED` 导出至 `_work/preview/<runId>/`。
- `formation_close({ workspaceRoot?, runId, reason? })`
  - 结束本次编队并归档 `.formation/active_run.json`，恢复工作区常态权限。
- `formation_scout` / `formation_local_verifier` / `formation_reporter`
  - 运行时 `ToolGuard` 硬锁角色的受限子代理工具（当 DSH 挂载 `spawn` 子代理后端时自动注册）。
