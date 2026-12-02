# Coagent

Coagent 0.3.0 在 Windows 上连接 Antigravity 与本机 Codex CLI。Neon 主控决定方案、数据结构和验收口径，按任务选用以下执行角色。

| 角色 | 交付 |
| --- | --- |
| Neon 主控 | 拆解需求、处理文字与局部微调、确定视觉风格并验收成稿 |
| `coagent-fast`（Flash） | 只读摘录指定材料，返回带路径和行号的精简文本 |
| `coagent-ops`（Hydrogen / Flash） | 按明确规则整理表格、做描述性统计或目录盘点，只生成新文件并附校验回执 |
| Codex | 通过 Bridge 完成仓库开发、复杂排错、正式科研绘图和需要隔离或回滚的修改 |

独立只读审查按需触发。用户明确要求、方法分歧影响核心结论、高风险架构变更或关键验收与排错受阻时，主控可调用下列审查工具。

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

安装器通过 npm 锁文件安装 Bridge 的运行依赖，检查 5 个 MCP 工具，在本机生成插件配置，并记录当前 Python 和 Node 的绝对路径。请保留虚拟环境。安装后重启 Antigravity，在插件管理中确认 Coagent 已启用，并在 MCP 列表中确认 `coagent-bridge` 已加载。

也可以从 [GitHub Releases](https://github.com/noice4seasons/coagent-skills/releases) 下载发布包，解压到固定目录，再从创建虚拟环境那一步开始。首次安装需要联网下载 npm 和 Python 依赖。

## 更新及模型选择

Git 安装方式在原仓库目录运行：

```powershell
git pull --ff-only
.\.venv\Scripts\python.exe -m pip install -r requirements.txt
.\.venv\Scripts\python.exe install.py
```

使用 ZIP 时，把新发布包解压到固定工具目录，使用已有虚拟环境运行同样的依赖安装与安装器命令。待当前任务完成后更新并重启 Antigravity。相同的运行文件会复用本机安装，更新保留本机模型偏好、审计历史和编辑授权。更换了 Node 或 Python 安装位置后，重新运行安装器刷新配置。

全新安装默认使用 GPT-6.2 Astra。切换到 Sol 时运行：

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

## 本机文件

| 位置 | 内容 |
| --- | --- |
| `%USERPROFILE%\.gemini\config\plugins\coagent` | Antigravity 规则、技能、coagent-fast、coagent-ops、scripts/ops_table_check.py 和本机 MCP 配置 |
| `%LOCALAPPDATA%\Coagent\<版本>-<摘要>` | 已安装的 Bridge、授权管理和模型切换脚本 |
| `%LOCALAPPDATA%\Coagent\history` | 任务、回执、快照及回滚清单 |
| `%LOCALAPPDATA%\Coagent\model.txt`、`edit-grants.json` | 本机模型偏好和项目编辑授权 |
| `%LOCALAPPDATA%\Coagent\plugin-backups` | 安装器替换本机已有配置时保存的原文件 |

仓库提供自有工作流文件、Bridge 可执行的 JavaScript/Python 源码、测试和依赖锁文件。本机账户、历史、授权、项目资料及第三方依赖均单独管理。

## 开发验证

在仓库根目录、已安装上述依赖的 Windows 电脑上运行。完整测试使用本机 Codex 的 Windows 只读沙箱执行 Node 测试样例，无需向付费模型发送任务。

```powershell
$env:COAGENT_PYTHON = (Resolve-Path .\.venv\Scripts\python.exe).Path
cd bridge
npm ci --omit=dev --ignore-scripts
npm test
```
