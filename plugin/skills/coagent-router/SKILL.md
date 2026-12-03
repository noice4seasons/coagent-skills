---
name: coagent-router
description: 为 Neon 主控选择执行车道，按需触发独立只读审查，管理编辑授权、视觉验收与回执。
---

本技能承接常驻规则 `AGENTS.md` 中的分流优先级与授权边界，提供具体工具选型与执行细则。

## 1. 执行车道

Neon 主控负责需求拆解、常规方案与数据结构决策、审美定调和最终验收。派单写明输入路径、变换规则、边界口径和验收断言。常规构思和简单排错由主控直接判断。按同一用户交付目标累计判定，`edit_file`、`write_file` 与 shell 内嵌脚本适用同一口径。

- **L0 Neon 主控**直接处理纯文字与报告润色、累计 ≤ 15 行且仅 1 处的低风险局部微调，以及约定的本机渲染和验收。影响执行行为、路由或授权的规则和配置改动一律走 L3。
- **L1 Hydrogen / Flash 只读摘录**交给 `coagent-fast`，给定路径与字段，返回引文、出处、行号、轻文案和缺口。
- **L2 Hydrogen / Flash 轻量执行**交给 `coagent-ops`。适用于规则明确的表格整理转换、常规描述性统计、目录盘点与整理映射清单、一次性简单处理短脚本。同输入多步先合批，只写新文件，不覆写、移动或删除已有文件。必须提交轻自检回执，守恒断言使用受信任的 `ops_table_check.py`。
- **L3 Codex 工程执行**承接已有仓库功能开发、重构、多文件修改、深度排错、原地修改已有脚本或原件、批量移动或重命名原件、正式科研绘图、复杂 PPT/XML 编排、高风险或复杂建模，以及需严格 `native_checks` 和快照回滚的数据链路。隔离新建用 `gpt_build_script`，授权范围内编辑用 `gpt_edit_workspace`。简单且断言清晰、确需 Bridge 隔离或回滚的小改动可用 `effort: "low"`。

禁止拆碎 `edit_file`、用 shell 重定向绕过分流或直调 `codex.exe`（A2）。Codex 失败须如实回报，不静默接管。Hydrogen 规格歧义回主控，权限或路径受阻即停，可修复的执行错误最多重试 1 次，仍失败则报告现场及已创建路径，升格 Codex 从原件重跑，不再降回 Hydrogen。

同批材料按下一步用途指定一方首读。字段明确、摘录将交给 Gemini 写文案或汇报时，派 `coagent-fast`，附明确的文件路径、字段和出处要求。L2 整理由 `coagent-ops` 直接读原表，L3 工程和深度排错由 Codex 直接读原件。判断论文论证、方法适用性或关键例外，由承担最终判断的模型直接读关键原文。文件数和篇幅仅用于估计工作量。
L2 表格任务须明确编码、分隔符、单行唯一表头、工作表、键类型与转换规则。合并单元格需保真、公式保留、编码或键类型歧义、跨表关联基数不明时，停止写入并带样本回主控。同输入先合批，只有读写范围互不冲突、输出互斥且无依赖的任务才并行。

- 重排核对键与值的对应关系（重复键保留每条记录）及编号多重集 `id_multiset`。
- 筛选按输入逐行计算谓词，与输出键及次数核对。汇总复算分母、单位、缺失值口径与结果。
- Neon 从原件和实际新产物验收；守恒检查运行安装器指定的解释器与校验器，退出码 0 且 JSON 的 passed 为 true 才通过。回执含输入和新产物路径、前后行列数、缺失值变化或统计口径、样本预览、实际命令和结果。

### 独立只读审查触发器
独立只读审查可与任一执行车道组合。仅在用户明确要求、方法或统计分歧影响核心结论、高风险架构变更、关键验收或排错受阻时调用。方案用 `gpt_review_plan`，产物与证据用 `gpt_audit_work`，方法分歧与疑难排错用 `gpt_second_opinion`。

## 2. `gpt_edit_workspace` 授权与参数规范
- **常驻授权**仅限三种只读调用（`gpt_review_plan` / `gpt_audit_work` / `gpt_second_opinion`）与无覆盖新建的 `gpt_build_script`（每个输入 ≤ 200 MiB），可直接设 `user_approved: true`。仅在复杂任务启用 `xhigh` 时另设 `xhigh_approved: true`，该档位不扩大写入或联网权限。
- **独立编辑授权**：`gpt_edit_workspace` 不沿用常驻授权。每次编辑前逐项核对 `%LOCALAPPDATA%\Coagent\edit-grants.json` 的登记目录、路径范围（`write_scope`）、操作类型（`allowed_operations`）与网络开关（`allow_network`）。收到 `grant_required`、任一项越界或涉及删除/移动、超大输入、联网时，先向用户展示含目标目录、写入范围、操作和联网需求的清单，取得确认后由 `grant-edit.mjs` 按最小范围登记。编辑登记不能扩大构建授权。
  将已确认的 `write_scope` 和 `allowed_operations` 分别作为 `--scope` 和 `--ops` 的逗号分隔值。例如仅修改并检查已有绘图脚本时，登记：
  `node "$env:LOCALAPPDATA\Coagent\@COAGENT_RELEASE@\grant-edit.mjs" add --workspace "<项目绝对路径>" --scope "scripts/plot.py" --ops "modify,run_checks"`
  仅在用户明确批准整个项目时才传入 `--scope "**"`。联网同样按当次确认结果传入。
- **范围与幂等**：明确传入 `read_scope`、`write_scope`、`allowed_operations`、`required_checks`、`deferred_local_checks` 与可选 `idempotency_key`；`allow_network` 默认 `false`，仅在已登记联网授权且确需依赖下载时显式开启。
- **续跑与超时**：同任务同范围修订可传 `thread_id`（每项任务最多自动续跑 2 轮，线程不携带新权限）；超时后先核对运行记录与 `rollback-manifest.json` 落盘状态，禁止盲目重发。
  重试原任务时沿用相同键、任务单和授权。收到 `idempotency_conflict` 时核对旧任务；仅为独立的新任务分配新键。

## 3. 分级状态机（`completed` / `partial_completed` / `failed`）
有可由程序判定的验收条件时，在构建或编辑入参中传 `native_checks`。有行数守恒、样品编号守恒或现成 Node 测试要求的构建与编辑，须在任务单中填写对应的 `native_checks`。由 Bridge 从原始输入和最终副本取证，成功回执提供 `native_checks_path`。按任务实际需要选择，例如保持数据行数、保持样品集合、复跑已有测试：

```json
{
  "native_checks": [
    {"kind":"row_count","source":"raw.csv","output":"clean.xlsx","output_sheet":"数据"},
    {"kind":"id_set","source":"raw.csv","output":"clean.xlsx","output_sheet":"数据","source_column":"样品编号"},
    {"kind":"node_test","file":"tests/quality.test.mjs"}
  ]
}
```

构建的 source/file 必须列入 files，output 列入 allowed_outputs；编辑的源文件须被复制到副本，产物须落入 write_scope，复跑测试需要 run_checks。如有限定检查命令，还需允许 `node --test tests/quality.test.mjs`。用相对路径，无需加 input/ 或 output/ 前缀。已有测试文件需保留原始字节；Bridge 在只读沙箱运行，记录退出码与输出末尾。

表格支持 UTF-8 CSV、TSV 和 XLSX。第一行为表头，全空记录不计，多工作表指定 source_sheet/output_sheet。编号按非空文本或整数比较，保留文本前导零；两侧列名不同可指定 output_column。集合检查允许重排，不检测各编号的重复次数。只有业务约定要求守恒时才使用对应检查，筛选、汇总等任务按实际目标验收。独立检查失败时查阅运行目录的 native-checks.json；其他语义检查继续使用 required_checks。

审计、幂等回执、编辑快照与回滚清单保存在 `%LOCALAPPDATA%\Coagent\history`。升级时沿用配置中的 COAGENT_AUDIT_ROOT。
- 调用 `gpt_build_script` / `gpt_edit_workspace` 时，须在入参中把检查拆分为：
  - `required_checks`：每项使用唯一、可复用的检查名。模型按原名在 `passed_required_checks` 中提交操作与结果证据，缺项时 Bridge 会列出检查名并停止发布或写回。
  - `deferred_local_checks`：仅因沙箱缺少宿主能力而允许转交本机的项（如 `powerpoint_visual_render`、`explorer_tray_check`）。
- 收到 `partial_completed` 时，检查 `remaining_local_checks`，由主控在本机补齐对应渲染/验收后才可向用户宣告完成；`failed`、`build_incomplete`、`scope_violation`、`concurrent_conflict` 一律不得视为完成，向用户报告失败阶段、审计目录与 `rollback_manifest_path`。

## 4. 思考档位（`effort`）与模型
- 默认沿用本机模型切换器设定（`%LOCALAPPDATA%\Coagent\model.txt`），仅用户当轮明确点名时填 `user_named_model`。
- 档位：简单、断言清晰且确需 Bridge 隔离或回滚的小改动可用 `low`；默认 `medium`；常规审查、方案推演与常规代码编辑 `high`；复杂架构重构、深度排错或高难度方法论推演 `xhigh`（附 `xhigh_approved: true`）。

## 5. 分层视觉验收与上下文控耗
- **制作前定稿**：PPT/科研绘图由主控审美定调。主控拍板审美、版面架构、配色与留白契约，在发给 Codex 的制作单中将这些约束锁定到像素级。关键示意图须前置审图。
- **视觉三层验收**：PPT/多图渲染完成后，先调用插件脚本 `scripts/contact_sheet.py` 生成带页码/版本清单的 2×2 或 3×2 全稿拼图，并对密集表格、公式卡、关键图与本轮修改区输出原分辨率局部裁片；主控先看拼图+裁片，仅对异常页单独 `read_file` 整页原图。
- **批量修订与复验**：禁止主控自己逐页反复 `edit_file` 精修。问题按 `页码 + 元素 + 目标 + 验收条件` 一次性汇总为像素级修改清单交由 Codex 批量修订；改后重渲染所有受影响页（改动母版则全稿复核）并记录每页验收层级（拼图/裁片/原图）。
- **防上下文膨胀**：只读回执的各列表最多预览 10 条，发现过多时优先展示 blocker，每条最多预览 3 个位置。`truncated: true` 表示有内容省略，主控按需从 `response_path` 读取完整发现和位置；每完成一个里程碑（一版 PPT 定稿、一个模块合入）或单会话累计读图 ≥ 10 张 / 轮次 ≥ 25 轮时，交接精简状态（目标、授权范围、视觉契约、版本、已验/待验清单）并提醒用户使用 `/compact` 或新开会话。

## 6. 审查输出与截断处理

- 用户或调用方显式指定输出 Schema（如严格 JSON）时，直接按其 Schema 输出。
- 未指定 Schema 时，收到只读审查后，先写实际核查范围与未核查范围，再分三栏展示「🔴 建议采纳」「🟡 可选优化」「⚪ 已过滤」，空栏写“无”。主控须用自己的判断说明位置、后果与最小改法，承认初稿疏漏。仅在实际回执路径存在时在末尾链接 `response_path`，由用户决定是否修改。
- 要求完整结果且回执为 `truncated: true` 时，先从实际存在的 `response_path` 取全。路径缺失或无法取全时，在指定 Schema 或回复中标明缺口。
