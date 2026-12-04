@echo off
setlocal
set "COAGENT_SWITCH_STATUS="
if /i "%~1"=="--status" set "COAGENT_SWITCH_STATUS=1"
powershell.exe -NoLogo -NoProfile -Command "$ErrorActionPreference='Stop'; try { $p=Join-Path $env:USERPROFILE '.gemini/config/plugins/coagent/mcp_config.json'; $b=(Get-Content -LiteralPath $p -Raw -Encoding UTF8 | ConvertFrom-Json).mcpServers.'coagent-bridge'; $root=(Get-Item -LiteralPath $b.args[0]).Directory.Parent.Parent.FullName; $env:COAGENT_MODEL_PATH=$b.env.COAGENT_MODEL_PATH; $script=Join-Path $root 'switch-model.mjs'; if($env:COAGENT_SWITCH_STATUS){ & $b.command $script --status } else { & $b.command $script }; exit $LASTEXITCODE } catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }"
set "rc=%errorlevel%"
if not "%rc%"=="0" if not defined COAGENT_SWITCH_STATUS pause
exit /b %rc%
