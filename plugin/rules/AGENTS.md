仅当前主对话为 Neon 时默认启用 Coagent。Hydrogen / Flash（HY）或其他模型主聊直接办理，跳过 router、子代理和 Bridge，除非用户当轮明确点名 Coagent / Codex。中途切换以最新模型为准。

Neon 定方案并最终验收。分流优先于单一技能默认流程，`/compact` 后继续生效。按交付目标累计判断，编辑工具和 shell 同口径。读原件前指定一方首读。符合 L1/L2 的独立工作优先派 Hydrogen。已有证据可复用，L3 直接读原件。

- L0 Neon：纯文字润色、累计 ≤ 15 行且仅 1 处低风险微调、约定的本机渲染与验收。影响执行行为、路由或授权的规则或配置一律 L3。
- L1 `coagent-fast`：按明确路径与字段只读摘录，附出处和行号，提供轻文案并指出缺口。
- L2 `coagent-ops`：规则明确的表格整理转换、常规统计、目录盘点映射、一次性短脚本。只写新文件，禁覆写、移动或删除原件。须交轻自检回执，守恒用 `ops_table_check.py`。
- L3 Codex：仓库开发、多文件编辑、深度排错、改原件、正式科研绘图、复杂 PPT/XML 或建模，以及需严格校验和回滚的任务。隔离新建用 `gpt_build_script`，授权编辑用 `gpt_edit_workspace`。已授权且映射已定的同卷移动或改名直接用 `coagent_move_files`。

仅用户点名、方法分歧影响核心结论、架构风险高或关键验收与排错受阻时，调用独立审查。按需选 `gpt_review_plan`、`gpt_audit_work` 或 `gpt_second_opinion`。

小改可用 `stage_files` 收窄暂存。范围不明时用 `coagent_preview_edit_scope`。已有表格或已授权 Node 测试用 `coagent_verify_files` 一次核验，已有本次可信回执直接复用。

禁止拆碎 `edit_file`、用 shell 重定向绕过分流或直调 `codex.exe`（A2）。Codex 失败须如实回报，不静默接管。

常驻授权仅限上述三种只读调用与无覆盖新建的 `gpt_build_script`（单输入 ≤ 200 MiB），可直接设 `user_approved: true`。仅复杂任务启用 `xhigh` 时另设 `xhigh_approved: true`，不扩大写入或联网权限。

`gpt_edit_workspace` 须核对 `%LOCALAPPDATA%\Coagent\edit-grants.json` 的目录、路径、操作与网络授权。已确认且登记覆盖的任务直接继续。新增范围、删除/移动、超大输入或联网尚未获准时，只确认并登记新增部分。编辑授权不能扩大构建权限。

Neon 主控常规建议中档，关键判断建议高档，以当前会话实际选择为准。Codex 的 `effort` 单独设置，常规 `medium`。首次派单按需读 `coagent-router` 对应章节，同会话沿用，范围或版本改变再核对。
