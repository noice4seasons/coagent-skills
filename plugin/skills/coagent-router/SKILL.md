---
name: coagent-router
description: Neon 主控按任务选择 Hydrogen、Codex 或本机工具，管理派单、授权与验收。其他主聊仅在用户当轮点名 Coagent 或 Codex 时使用。
---

仅当前主对话为 Neon 时默认启用。Hydrogen / Flash（HY）及其他模型主聊直接办理，默认不加载本技能、不派子代理、不调用 Bridge。用户当轮明确点名 Coagent / Codex 时按所点范围执行。中途切换模型，以最新选择为准。该入口不改变既有工具权限和编辑授权。

## 1. 执行车道

Neon 负责需求拆解、方案、审美和最终验收。先复用已有证据或直接调用适用的本机工具。需要处理材料且符合 L1/L2 时优先派 Hydrogen，一次交付可独立完成的工作。常规构思和简单排错由主控判断。按同一交付目标累计判定，`edit_file`、`write_file` 与 shell 内嵌脚本适用同一口径。

- **L0 Neon 主控**直接处理纯文字与报告润色、累计 ≤ 15 行且仅 1 处的低风险局部微调，以及约定的本机渲染和验收。影响执行行为、路由或授权的规则和配置改动一律走 L3。
- **L1 Hydrogen / Flash 只读摘录**交给 `coagent-fast`，给定路径与字段，返回引文、出处、行号、轻文案和缺口。
- **L2 Hydrogen / Flash 轻量执行**交给 `coagent-ops`。适用于规则明确的表格整理转换、常规描述性统计、目录盘点与整理映射清单、一次性简单处理短脚本。同输入多步先合批，只写新文件，不覆写、移动或删除已有文件。必须提交轻自检回执，守恒断言使用受信任的 `ops_table_check.py`。
- **L3 Codex 工程执行**承接已有仓库功能开发、重构、多文件修改、深度排错、原地修改已有脚本或原件、需要同时改内容的目录迁移、正式科研绘图、复杂 PPT/XML 编排、高风险或复杂建模，以及需严格 `native_checks` 和快照回滚的数据链路。隔离新建用 `gpt_build_script`，授权范围内编辑用 `gpt_edit_workspace`。源和目标的相对路径映射已确定、同卷且目标均不存在的纯文件移动由主控调用 `coagent_move_files`，按已有编辑登记核对源和目标，再整批提交。路径映射已提供时可直接使用，无需先派 L2 再派 L3。跨卷、覆盖、移动时还要改内容的情形另按操作与授权评估，适用时走 `gpt_edit_workspace`。

禁止拆碎 `edit_file`、用 shell 重定向绕过分流或直调 `codex.exe`（A2）。Codex 失败须如实回报，不静默接管。Hydrogen 规格歧义回主控，权限或路径受阻即停，可修复的执行错误最多重试 1 次，仍失败则报告现场及已创建路径，升格 Codex 从原件重跑，不再降回 Hydrogen。

同批材料按用途指定一方首读。摘录或轻文案给出路径、字段和出处要求，派 `coagent-fast`。盘点或转换给 `coagent-ops` 指定实际输出路径，长清单留在文件中。主控复用可定位的回执，仅在输入或产物版本变化、证据缺失或冲突时补读相关范围。L3 工程和深度排错由 Codex 直接读原件。论文的关键论证、统计方法与影响结论的例外，由承担判断的模型直接核对关键原文或原始数据。
L2 表格任务须明确编码、分隔符、单行唯一表头、工作表、键类型与转换规则。合并单元格需保真、公式保留、编码或键类型歧义、跨表关联基数不明时，停止写入并带样本回主控。同输入先合批，只有读写范围互不冲突、输出互斥且无依赖的任务才并行。

- 重排核对键与值的对应关系（重复键保留每条记录）及编号多重集 `id_multiset`。
- 筛选按输入逐行计算谓词，与输出键及次数核对。汇总复算分母、单位、缺失值口径与结果。
- 由安装器指定的解释器与校验器直接比对原件和新产物。同一对文件的多个断言合并为一次运行。Neon 核对回执的路径、断言、退出码 0 和 JSON 的 passed 字段。已有对应证据且产物未变时无需再启动同一校验，仅在证据缺失、结果异常或产物改变时补验。回执含输入和新产物路径、前后行列数、缺失值变化或统计口径、样本预览、实际命令和结果。

### 独立只读审查触发器
清理目录前，区分命名相似的候选版本，核对实际入口、引用或用户指定的现行版本。科研结论依赖阈值时，让执行者报告触发的样品数，并比较改变或移除阈值后的结果。主控核实证据后再决定如何表述。

独立只读审查可与任一执行车道组合。仅在用户明确要求、方法或统计分歧影响核心结论、高风险架构变更、关键验收或排错受阻时调用。方案用 `gpt_review_plan`，产物与证据用 `gpt_audit_work`，方法分歧与疑难排错用 `gpt_second_opinion`。

## 2. `gpt_edit_workspace` 授权与参数规范
- **常驻授权**仅限三种只读调用（`gpt_review_plan` / `gpt_audit_work` / `gpt_second_opinion`）与无覆盖新建的 `gpt_build_script`（每个输入 ≤ 200 MiB），可直接设 `user_approved: true`。仅在复杂任务启用 `xhigh` 时另设 `xhigh_approved: true`，该档位不扩大写入或联网权限。
- **独立编辑授权**：`gpt_edit_workspace` 不沿用常驻授权。每次编辑前逐项核对 `%LOCALAPPDATA%\Coagent\edit-grants.json` 的登记目录、路径范围（`write_scope`）、操作类型（`allowed_operations`）与网络开关（`allow_network`）。已有明确授权覆盖本次具体清单时，直接沿用有效登记。登记缺失但已有同范围的明确确认时，可按该确认用 `grant-edit.mjs` 登记后继续。仅当新范围、删除/移动、超大输入或联网尚未获授权时，列明需要补充的授权并取得确认。编辑登记不能扩大构建授权。
  将已确认的 `write_scope` 和 `allowed_operations` 分别作为 `--scope` 和 `--ops` 的逗号分隔值。例如仅修改并检查已有绘图脚本时，可从当前配置定位本版（`@COAGENT_RELEASE@`）的授权入口。

  ```powershell
  $config = Get-Content -Raw "$HOME/.gemini/config/plugins/coagent/mcp_config.json" | ConvertFrom-Json
  $server = $config.mcpServers.'coagent-bridge'
  $runtime = (Get-Item -LiteralPath $server.args[0]).Directory.Parent.Parent.FullName
  & $server.command (Join-Path $runtime 'grant-edit.mjs') add --workspace "<项目绝对路径>" --scope "scripts/plot.py" --ops "modify,run_checks"
  ```
  仅在用户明确批准整个项目时才传入 `--scope "**"`。联网同样按当次确认结果传入。
- **范围与幂等**：明确传入 `read_scope`、`write_scope`、`allowed_operations`、`required_checks`、`deferred_local_checks` 与可选 `idempotency_key`；`allow_network` 默认 `false`，仅在已登记联网授权且确需依赖下载时显式开启。
- **续跑与超时**：同任务同范围修订可传 `thread_id`（每项任务最多自动续跑 2 轮，线程不携带新权限）；超时后先核对运行记录与 `rollback-manifest.json` 落盘状态，禁止盲目重发。
  重试原任务时沿用相同键、任务单和授权。收到 `idempotency_conflict` 时核对旧任务；仅为独立的新任务分配新键。

## 3. 分级状态机（`completed` / `partial_completed` / `failed`）
路径明确的小改使用精确的读写范围。需要沿用较宽的授权时，可以用 `stage_files` 列出实际依赖，`write_scope` 仍按本次编辑目标收窄。仅当通配范围大小不清楚时使用 `coagent_preview_edit_scope` 估算文件数和总字节，避免给每次小改都加一轮预览。

独立核对已有产物时，将行数、编号集合和编号次数等断言放在一个 `coagent_verify_files` 调用的 `checks` 数组中。对已有 Node 测试，沿用覆盖该测试路径的 `run_checks` 授权和命令清单。检查在本机只读沙箱执行。已在同轮编辑或构建的 `native_checks` 中取得同一产物证据时直接复用，无需重复执行。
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

把同一输入和产物的行数及各编号列一次列入 native_checks。Bridge 会合并校验并按原顺序保留每项证据。已有 Bridge 独立校验覆盖的断言，无需另派模型重读两份表。表格支持 UTF-8 CSV、TSV 和 XLSX。第一行为表头，全空记录不计，多工作表指定 source_sheet/output_sheet。编号按非空文本或整数比较，保留文本前导零；两侧列名不同可指定 output_column。集合检查允许重排，不检测各编号的重复次数。只有业务约定要求守恒时才使用对应检查，筛选、汇总等任务按实际目标验收。独立检查失败时查阅运行目录的 native-checks.json；其他语义检查继续使用 required_checks。

从 MCP 配置的 `COAGENT_AUDIT_ROOT` 和本次回执读取审计路径，回滚备份位置以实际清单为准。不要根据盘符或旧安装目录推测。
- 调用 `gpt_build_script` / `gpt_edit_workspace` 时，须在入参中把检查拆分为：
  - `required_checks`：每项使用唯一、可复用的检查名。模型按原名在 `passed_required_checks` 中提交操作与结果证据，缺项时 Bridge 会列出检查名并停止发布或写回。
  - `deferred_local_checks` 用于须借助宿主的检查，例如 PowerPoint 渲染、交互检查或依赖仅安装在宿主的完整测试套件。派单时把必做项依赖填入 `check_prerequisites`，例如 `[{"check":"bridge_unit_tests","cwd":"bridge","node_packages":["zod"],"files":["tests/bridge-workspace.test.mjs"]}]`，Bridge 在启动模型前核查副本。能在副本运行的测试仍为必做项。已知缺依赖的套件预先列为本机验收，变更交付后实际运行并报告结果。遇到代码错误不得改列为延期。整理目录时单独考虑生成缓存和虚拟环境，按实际目标指定范围。
- 收到 `partial_completed` 时，检查 `remaining_local_checks`，由主控在本机补齐对应渲染/验收后才可向用户宣告完成；`failed`、`build_incomplete`、`scope_violation`、`concurrent_conflict` 一律不得视为完成，向用户报告失败阶段、审计目录与 `rollback_manifest_path`。

## 4. 思考档位（`effort`）与模型
- **Neon 主控**常规分流与有明确断言的验收建议中档。统计口径可能改变核心结论、证据冲突、高风险架构或关键视觉验收难以判定时建议高档。以主聊实际选择为准，技能不会自动切换。
- **Codex 执行端**沿用本机模型偏好（`%LOCALAPPDATA%\Coagent\model.txt`），仅用户当轮明确点名时填 `user_named_model`。Bridge 的 `effort` 只作用于该次 Codex 调用。常规审查、方案与编辑用 `medium`，步骤和断言明确的简单任务用 `low`，复杂架构、深度排错或关键方法分歧用 `high`。确需 `xhigh` 且已授权时附 `xhigh_approved: true`。
- 派给 Sol 或 Astra 时，将输入与目标路径、规则与关键例外、验收断言写进任务单，按需列明统计口径、指定字体或视觉模板。执行端不会自动继承主控技能。模型切换本身不触发独立复审。

## 5. 分层视觉验收与上下文控耗
- **制作前定稿**：PPT/科研绘图由主控审美定调。主控拍板审美、版面架构、配色与留白契约，在发给 Codex 的制作单中将这些约束锁定到像素级。关键示意图须前置审图。
- **视觉三层验收**：PPT/多图渲染完成后，先调用插件脚本 `scripts/contact_sheet.py` 生成带页码/版本清单的 2×2 或 3×2 全稿拼图，并对密集表格、公式卡、关键图与本轮修改区输出原分辨率局部裁片；主控先看拼图+裁片，仅对异常页单独 `read_file` 整页原图。
- **批量修订与复验**：禁止主控自己逐页反复 `edit_file` 精修。问题按 `页码 + 元素 + 目标 + 验收条件` 一次性汇总为像素级修改清单交由 Codex 批量修订；改后重渲染所有受影响页（改动母版则全稿复核）并记录每页验收层级（拼图/裁片/原图）。
- 同一任务优先沿用会话。上下文过长或旧版本干扰当前判断时，按需 `/compact`，保留目标、当前版本、已核实路径与证据摘要、授权范围及待验项。需要独立复核或开始另一项任务时再新开会话。

## 6. 审查输出与截断处理

- 用户或调用方显式指定输出 Schema（如严格 JSON）时，直接按其 Schema 输出。
- 未指定 Schema 时，说明实际核查范围、重要发现和未覆盖项。仅在影响选择时区分采纳、可选与不采纳的建议，准确指出位置、后果和最小改法。仅在实际回执路径存在时在末尾链接 `response_path`，由用户决定是否修改。
- 要求完整结果且回执为 `truncated: true` 时，先从实际存在的 `response_path` 取全。路径缺失或无法取全时，在指定 Schema 或回复中标明缺口。
