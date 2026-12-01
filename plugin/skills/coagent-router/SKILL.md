---
name: coagent-router
description: 按科研与开发任务性质积极分流至直接答复、Flash 前置摘录、Codex 深度审查/隔离新建/受控原地编辑；管理编辑授权、分层视觉验收、分级状态机与回执限长。
---

本技能承接常驻规则 `AGENTS.md` 中的分流优先级与授权边界，提供具体工具选型与执行细则。

## 1. 任务分级与工具路由
- **L0 主控极轻任务**：简短答疑、纯文字润色、或同一用户交付目标累计 **≤ 15 行且仅 1 处**的低风险局部微调；约定的本机渲染/验收命令。
- **L1 前置摘录与轻文案（`coagent-fast` / Flash）**：
  - 摘取明确字段、引文或出处供 Gemini 写作时，把文件绝对路径、要摘的字段和引用格式交给 Flash。文件数和行数只用于估计时间。
  - 核数据、改脚本或排错由 Codex 从原件直接办理。论文论证、方法选择和需要上下文的关键例外，由承担最终判断的模型首读原文。
- **L2 独立分析与只读审查（构思/排错前置调用，勿等主控硬扛）**：
  - 实验方案、论文/课题构思、PPT 逻辑框架：`gpt_review_plan`
  - 数据核对、单位、公式推导、现有代码/脚本审计：`gpt_audit_work`
  - 疑难报错、统计/研究方法选型、多角度深度分析：`gpt_second_opinion`
- **L3 动手实现与迭代（Codex 主力执行）**：
  - **新建独立脚本 / 数据处理 / 科研绘图**：用 `gpt_build_script`（隔离副本执行 + 白名单发布新文件）。
  - **已有代码仓库开发 / Bug 修复 / 已有 PPT 与绘图脚本迭代**：用 `gpt_edit_workspace`（Bridge 校验 `edit-grants.json` 授权 → 隔离副本执行 → Bridge 实测差异与越界拦截 → 统一逐文件前像快照原子写回）。
  - 严禁通过拆碎 `edit_file`、shell 重定向写长脚本或直调 `codex.exe`（A2）绕过 Bridge。

## 2. `gpt_edit_workspace` 授权与参数规范
- 首次编辑前检查 `%LOCALAPPDATA%\Coagent\edit-grants.json`。收到 `grant_required` 时，向用户展示目标目录、写入范围、操作和联网需求，请用户确认。
  将已确认的 `write_scope` 和 `allowed_operations` 分别作为 `--scope` 和 `--ops` 的逗号分隔值。例如仅修改并检查已有绘图脚本时，登记：
  `node "$env:LOCALAPPDATA\Coagent\@COAGENT_RELEASE@\grant-edit.mjs" add --workspace "<项目绝对路径>" --scope "scripts/plot.py" --ops "modify,run_checks"`
  仅在用户明确批准整个项目时才传入 `--scope "**"`。联网同样按当次确认结果传入。
- **范围与幂等**：明确传入 `read_scope`、`write_scope`、`allowed_operations`、`required_checks`、`deferred_local_checks` 与可选 `idempotency_key`；`allow_network` 默认 `false`，仅在已登记联网授权且确需依赖下载时显式开启。
- **续跑与超时**：同任务同范围修订可传 `thread_id`（每项任务最多自动续跑 2 轮，线程不携带新权限）；超时后先核对运行记录与 `rollback-manifest.json` 落盘状态，禁止盲目重发。
  重试原任务时沿用相同键、任务单和授权。收到 `idempotency_conflict` 时核对旧任务；仅为独立的新任务分配新键。

## 3. 分级状态机（`completed` / `partial_completed` / `failed`）
有可由程序判定的验收条件时，在构建或编辑入参中传 `native_checks`。按任务实际需要选择，例如保持数据行数、保持样品集合、复跑已有测试：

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
- 档位：轻度核对 `medium`；常规审查、方案推演与常规代码编辑 `high`；复杂架构重构、深度排错或高难度方法论推演 `xhigh`（附 `xhigh_approved: true`）。

## 5. 分层视觉验收与上下文控耗
- **视觉三层验收**：PPT/多图渲染完成后，先调用插件脚本 `scripts/contact_sheet.py` 生成带页码/版本清单的 2×2 或 3×2 全稿拼图，并对密集表格、公式卡、关键图与本轮修改区输出原分辨率局部裁片；主控先看拼图+裁片，仅对异常页单独 `read_file` 整页原图。
- **批量修订与复验**：问题按 `页码 + 元素 + 目标 + 验收条件` 一次性汇总给 Codex 修改；改后重渲染所有受影响页（改动母版则全稿复核）并记录每页验收层级（拼图/裁片/原图）。
- **防上下文膨胀**：只读回执的各列表最多预览 10 条，发现过多时优先展示 blocker，每条最多预览 3 个位置。`truncated: true` 表示有内容省略，主控按需从 `response_path` 读取完整发现和位置；每完成一个里程碑（一版 PPT 定稿、一个模块合入）或单会话累计读图 ≥ 10 张 / 轮次 ≥ 25 轮时，交接精简状态（目标、授权范围、视觉契约、版本、已验/待验清单）并提醒用户使用 `/compact` 或新开会话。
