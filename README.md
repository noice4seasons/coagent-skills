# Coagent

Coagent 0.5.0 在 Windows 上连接 Antigravity 与本机 Codex CLI。只有 Neon 主聊默认启用 Coagent。主动选 Hydrogen 主聊时直接办理，当轮点名 Coagent 或 Codex 时才启用分流。

| 角色 | 交付 |
| --- | --- |
| Neon 主控 | 日常建议中档。科研方法取舍、有效版本不明或关键证据冲突时，可在原聊天手动切高档判断，完毕后切回 |
| `coagent-fast`（Hydrogen） | 只读摘录指定材料，返回带路径和行号的精简文本 |
| `coagent-ops`（Hydrogen） | 按明确规则整理表格、做描述性统计或目录盘点，只生成新文件并附校验回执 |
| Codex | 通过 Bridge 完成仓库开发、复杂排错、正式科研绘图和需要隔离或回滚的修改 |

这些角色按需选用。输入、规则和输出明确且可独立验收的轻任务优先交给 Hydrogen。仓库修改直接交给 Sol 或 Astra，任务单写明影响结论的口径、例外与验收条件。下游的 `effort` 与 Neon 档位分别设置。已有结果只需程序核验时直接用本机工具。独立只读审查用于用户明确要求、方法分歧影响核心结论、高风险架构变更或关键验收受阻的情形。

## 在另一台 Windows 电脑安装

准备 Windows、Git、带 npm 的 Node.js 22 或以上版本、Python 3.10 或以上版本，以及本机已安装的 Antigravity 和 Codex CLI。分别在两边登录自己的账户。Bridge 使用 Codex CLI 当前的登录状态。要走 ChatGPT 订阅，请先用 `codex login status` 核对登录方式。系统自带的工具入口和权限沙箱随 CLI 版本而异，本项目使用支持 `codex exec` 和 `codex sandbox -P :read-only` 的 Windows 版本。

在 PowerShell 中运行以下命令。建议把仓库放在长期保留的工具目录，方便以后更新。

```powershell
git clone https://github.com/noice4seasons/coagent-skills.git
cd coagent-skills
python -m venv .venv
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe install.py
```

安装器按 npm 锁文件准备运行依赖，升级时可以复用锁文件相同的现有安装。它检查 8 个 MCP 工具，并在插件配置中记录 Python、Node 和缓存的绝对路径。默认缓存为 `D:\CoagentCache`，没有 D 盘的工位可在初装时传 `--cache-dir E:\CoagentCache`。请保留 Python 环境。若 Antigravity 已打开，在任务结束后重载插件或重启，使已有 MCP 连接使用新配置。

也可以从 [GitHub Releases](https://github.com/noice4seasons/coagent-skills/releases) 下载发布包，解压到固定目录，再从创建虚拟环境那一步开始。首次安装需要联网下载 npm 和 Python 依赖。

## 更新及模型选择

Git 安装方式在原仓库目录运行：

```powershell
git pull --ff-only
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe install.py
```

使用 ZIP 时，把新发布包解压到固定工具目录，使用已有虚拟环境运行同样的依赖安装与安装器命令。待当前任务完成后更新并重启 Antigravity。相同的运行文件会复用本机安装，更新保留本机模型偏好、审计历史和编辑授权。更换了 Node 或 Python 安装位置后，重新运行安装器刷新配置。

全新安装默认使用 GPT-6.2 Astra，更新时保留现有选择。双击仓库里的 `switch-model.cmd`，输入 1 选 Astra，输入 2 选 Sol。它每次从已安装的 MCP 配置查找 Node 和 Bridge，下次派单即生效。可以用 `switch-model.cmd --status` 只查看实际模型。部署时也可以明确指定 Sol。

```powershell
.\.venv\Scripts\python.exe install.py --model sol
```

切回时使用 `--model astra`。实际可用模型以本机 Codex 账户为准。若自检找不到 Codex，可在安装前设置 `$env:COAGENT_CODEX_PATH` 为本机 `codex.exe` 的完整路径。

## 工具与权限

| 工具 | 用途 |
| --- | --- |
| `gpt_review_plan` | 只读审查方案、实验设计和汇报逻辑 |
| `gpt_audit_work` | 只读核对脚本、公式、数据样本和产物 |
| `gpt_second_opinion` | 就方法选择或疑难问题获取第二意见 |
| `gpt_build_script` | 在隔离副本中构建，仅发布白名单内的新文件 |
| `gpt_edit_workspace` | 在授权范围的副本内编辑，检查实际差异后备份并写回 |
| `coagent_move_files` | 给出已获准的同卷文件映射，直接移动普通文件，无需调用模型或暂存内容 |
| `coagent_preview_edit_scope` | 按本轮编辑授权统计将暂存的文件数、总字节和路径样例，只读元数据 |
| `coagent_verify_files` | 本机合批验收已有表格，或在只读、禁网沙箱执行已获准的现有 Node 测试，无需发起模型调用 |

随包路由含常驻分流约定：只读审查、获准的新文件构建及复杂任务的高推理档位可由主控直接派单。安装前可查看 [主控规则](plugin/rules/AGENTS.md) 和 [路由技能](plugin/skills/coagent-router/SKILL.md)。新电脑的项目编辑权限需要按目录和操作单独登记。不要从另一台电脑复制授权文件。

例如，仅授权指定项目中已有的绘图脚本修改和运行检查。安装器会输出 Runtime 目录，可在 PowerShell 中按下例取得当前入口：

```powershell
$pluginFile = Join-Path $env:USERPROFILE '.gemini\config\plugins\coagent\mcp_config.json'
$bridge = (Get-Content -Raw -LiteralPath $pluginFile | ConvertFrom-Json).mcpServers.'coagent-bridge'
$runtime = Split-Path (Split-Path (Split-Path $bridge.args[0]))
$grant = Join-Path $runtime 'grant-edit.mjs'
& $bridge.command $grant add --workspace 'D:\Projects\example' --scope 'scripts/plot.py' --ops 'modify,run_checks'
& $bridge.command $grant list
```

将示例目录和文件换成自己确实要授权的范围。构建脚本的执行环境默认禁网；编辑任务联网需要本机登记的网络权限和该次请求的显式开关。模型调用使用云端服务。

## 科研数据验收

构建和编辑均可声明 `native_checks`。Bridge 直接读取指定的输入与产物，或在只读沙箱里复跑已有 Node 测试。下面的两个条件适用于清洗后必须保留所有非空数据行和样品编号的任务：

```json
{
  "native_checks": [
    {"kind": "row_count", "source": "raw.csv", "output": "clean.xlsx", "output_sheet": "数据"},
    {"kind": "id_set", "source": "raw.csv", "output": "clean.xlsx", "output_sheet": "数据", "source_column": "样品编号"}
  ]
}
```

表格支持 UTF-8 CSV、TSV 和 XLSX。首行为表头，多工作表文件需要指明工作表。编号集合允许合法重复和重排；各编号的重复次数可能变化。测试退出码检查使用 `{"kind":"node_test","file":"tests/quality.test.mjs"}`。独立检查失败会阻止产物发布或项目写回，回执中可找到具体错误。

轻量快车道由安装器注入 Python 与 `scripts/ops_table_check.py` 的绝对路径。除行数和编号集合外，该校验器还支持 `id_multiset` 核对每个编号的出现次数。仅退出码 0 且 JSON 中 `passed` 为 `true` 表示通过。

## 文件移动与验收

已知小改涉及哪些文件时，给 `gpt_edit_workspace` 明确的 `read_scope` 和 `write_scope`。如果任务需要沿用较宽的模式，可以传 `stage_files` 列出本轮确实要读的现有输入。省略该字段保留原有范围语义。只有在通配范围大小不清楚时才需要调用 `coagent_preview_edit_scope`。预览与编辑共用同一套选取规则，预览不会读取内容或创建副本。

例如，修改 `scripts/plot.py` 且只需两份输入时，传入以下范围字段。宽泛的读范围不再导致整个工程被复制。

```json
{"read_scope":["**"],"write_scope":["scripts/plot.py"],"stage_files":["raw/data.csv","config/plot.json"],"allowed_operations":["modify"]}
```

只需复核已有产物时，直接提交 `coagent_verify_files`。例如在同一次调用中核对 `row_count` 和 `id_multiset`，可同时发现行数变化和重复编号次数变化。填写 `workspace`、`user_approved: true` 和 `checks`；检查对象沿用上面的 `native_checks` 格式。原表和产物均相对于该工作目录。已声明的 Node 测试入口需要 `run_checks` 授权，如有限定命令还需允许对应的 `node --test` 命令。只读沙箱不支持的宿主操作仍须按任务要求单独验收。回执和各项证据保存在运行审计目录。

同卷批量归档可以用 `coagent_move_files`。任务单提供 `workspace`、`user_approved: true`、`write_scope` 和 `moves`。例如路径对为 `{"from":"draft/a.csv","to":"archive/a.csv"}`，两端均须受同一项 move 授权覆盖。目标须不存在。映射不能含重复端点或链式依赖。普通移动保留可逆清单，不另存整份数据；如果目标事后被用户修改，回滚会报告冲突并保留该文件。跨卷、覆盖或同时改内容使用常规编辑。目录整理应先限定材料范围，明确是否包含缓存、虚拟环境和生成物。

同一对表格的行数与多个编号断言应在一次调用中提交，Bridge 合并读取。必做测试可声明 `check_prerequisites`。例如 `[{"check":"bridge_unit_tests","cwd":"bridge","node_packages":["zod"],"files":["tests/bridge-workspace.test.mjs"]}]`。缺少已声明依赖时会在模型启动前返回。仅宿主能执行的测试应事先列入 `deferred_local_checks`。当必做项通过、延期项均已获批且有证据时，Bridge 统一返回 `partial_completed` 并列出剩余验收。

普通编辑在计算差异时可临时保留已改变文件的确切字节，发布时复用。每批最多 16 MiB，同尺寸文件仅在不超过 4 MiB 时参与；新增或大小有变的文件可使用剩余预算。含 Node 测试的编辑仍走原校验流程。只有表格核验时，超预算的大输出可复用核验器计算的 SHA，发布时再次校验实际复制的字节。构建时，需独立核验的输入和产物都在复制时计算摘要。文件无变更时保留回执和可查询的空回滚清单，跳过 Git 状态、备份及提交事务。

## 本机文件与清理

| 位置 | 内容 |
| --- | --- |
| `%USERPROFILE%\.gemini\config\plugins\coagent` | Antigravity 规则、技能、coagent-fast、coagent-ops、scripts/ops_table_check.py 和本机 MCP 配置 |
| `D:\CoagentCache\releases` | 新安装的 Bridge、移动助手及管理脚本 |
| `%LOCALAPPDATA%\Coagent\toolchain\node` | 从旧发行目录迁出的独立 Node、许可及已有的 npm。工具链位于当前用户目录，以便 Windows 只读沙箱运行 Node 测试。已安装常规 Node.js 的工位可直接使用其稳定路径 |
| `D:\CoagentCache\stage`、`tmp` | 隔离副本与工具临时空间。模型子进程有独立临时目录 |
| `D:\CoagentCache\history`、`backups` | 任务、回执、分阶段耗时、回滚清单与修改前的内容 |
| `%LOCALAPPDATA%\Coagent\model.txt`、`edit-grants.json` | 本机模型偏好和项目编辑授权 |
| `D:\CoagentCache\plugin-backups` | 安装器替换本机插件配置时保存的原文件 |

构建和编辑在成功、失败、取消后都清理本轮隔离副本。Bridge 在启动后、持续运行期间每天检查一次有归属记录的遗留目录和经过保留期的已结束任务。默认回滚保留期为 30 天，可在安装时指定 `--retention-days 60`。到期处理留下明确的到期记录，并压缩大型清单。进行中的任务、有冲突的回滚和无法确认归属的文件保留。审计摘要、线程与幂等索引继续保留，以便查询。程序关闭期间不会唤醒电脑执行清理，下次启动时再检查。

升级会把旧审计记录导入 D 盘，并更新新副本中的回滚引用。旧审计和已发布的项目产物原样保留。项目的输入与最终输出仍按任务指定的路径存放。本配置只改变 Coagent 管理的缓存和子进程临时目录，不改 Windows 全局 TEMP、Codex 帐户或其它程序的缓存。

在上面的 PowerShell 示例已取得 `$runtime` 和 `$bridge` 后，可以预览或立即执行清理。

```powershell
$clean = Join-Path $runtime 'bridge\scripts\cleanup.mjs'
& $bridge.command $clean --preview
& $bridge.command $clean --apply
```

每个建档的调用都有 `metrics.json`，只读范围预览不建档。除各阶段耗时外，编辑还记录 `input_files`、`input_bytes`、`diff_bytes`、`postimage_avoided_read_bytes`、`verified_diff_bytes` 等值。这些是文件逻辑字节数。CLI 时间包含模型、网络以及它执行的工具。

排查换档效果时，同类任务分别比较首次验收、用户纠错、端到端等待时间和两端用量。模型进程启动后会记录 `codex_model` 与 `codex_effort`。CLI 返回用量时，`codex_usage` 保存实际提供的 `input_tokens`、`cached_input_tokens` 和 `output_tokens`；输入总量已含缓存读取。缺失计数会省略。Neon 和 Hydrogen 的用量从 Antigravity 侧查看，订阅额度以各端实际显示为准。

仓库提供自有工作流文件、Bridge 可执行的 JavaScript/Python 源码、测试和依赖锁文件。本机账户、历史、授权、项目资料及第三方依赖均单独管理。

## 开发验证

在仓库根目录、已安装上述依赖的 Windows 电脑上运行。完整测试使用本机 Codex 的 Windows 只读沙箱执行 Node 测试样例，无需向付费模型发送任务。

```powershell
$env:COAGENT_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
cd bridge
npm ci --omit=dev --ignore-scripts
npm test
```

在仓库根目录运行 `python -m unittest discover -s tests` 可核对安装、迁移和路由规则。首次切换模型时先保持另一端设置不变，以便区分任务复杂度和模型变化。
