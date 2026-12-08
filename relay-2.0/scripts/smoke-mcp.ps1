# scripts/smoke-mcp.ps1 — MCP stdio smoke test (PowerShell 5.1 compatible)
# 用途：对 context-server / office-server / cu-server 发 initialize + notifications/initialized + tools/list，
#       断言 serverInfo.name 存在、tools 非空、notification 不回包、stdout 无 JSON 噪声。
# 注意：没构建的 server 记 SKIP（未跑 != 通过），退出码 2。
[CmdletBinding()]
param(
  [string[]]$Servers = @("context","office","cu"),
  [string]$BinDir = "",
  [int]$TimeoutSec = 30,
  [string]$LogRoot = ""
)
$ErrorActionPreference = "Continue"
$Root = Split-Path -Parent $PSScriptRoot
if (-not $BinDir)  { $BinDir  = Join-Path $Root "target\debug" }
if (-not $LogRoot) { $LogRoot = Join-Path $Root ("artifacts\smoke-mcp-" + (Get-Date -Format "yyyyMMdd-HHmmss")) }
$Servers = @($Servers | ForEach-Object { $_ -split "," } | Where-Object { $_ })
New-Item -ItemType Directory -Force -Path $LogRoot | Out-Null

$Specs = @{
  context = @{ Exe = "context-server"; Env = @{ RELAY_CONTEXT_STATE = (Join-Path $LogRoot "context-state.json") } }
  office  = @{ Exe = "office-server";  Env = @{
      WOPI_ROOT       = (Join-Path $LogRoot "office-docs")
      WOPI_PROOF_KEY  = "c21va2UtcHJvb2Yta2V5LTMyLWJ5dGVzLWxvbmctISE="
      WOPI_PUBLIC_URL = "http://127.0.0.1:8080" } }
  cu      = @{ Exe = "cu-server";      Env = @{} }
}

$RpcLines = @(
  '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"qa-smoke","version":"1.0"}}}',
  '{"jsonrpc":"2.0","method":"notifications/initialized"}',
  '{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}'
)

$Results = @()
foreach ($name in $Servers) {
  if (-not $Specs.ContainsKey($name)) {
    $Results += [pscustomobject]@{ Server=$name; Status="SKIP"; Detail="未知 server 名"; Tools=0; Responses=0; Noise=0; Exit=$null }
    continue
  }
  $spec = $Specs[$name]
  $exe = Join-Path $BinDir ($spec.Exe + ".exe")
  $logFile = Join-Path $LogRoot ("mcp-" + $name + ".log")
  if (-not (Test-Path -LiteralPath $exe)) {
    $Results += [pscustomobject]@{ Server=$name; Status="SKIP"; Detail=("缺少可执行文件 " + $exe + "（未构建）"); Tools=0; Responses=0; Noise=0; Exit=$null }
    Set-Content -LiteralPath $logFile -Encoding UTF8 -Value ("SKIP: missing " + $exe)
    continue
  }
  $psi = New-Object System.Diagnostics.ProcessStartInfo
  $psi.FileName = $exe
  $psi.WorkingDirectory = $LogRoot
  $psi.UseShellExecute = $false
  $psi.RedirectStandardInput = $true
  $psi.RedirectStandardOutput = $true
  $psi.RedirectStandardError = $true
  $psi.CreateNoWindow = $true
  foreach ($k in $spec.Env.Keys) { $psi.EnvironmentVariables[$k] = [string]$spec.Env[$k] }
  $p = New-Object System.Diagnostics.Process
  $p.StartInfo = $psi
  $started = $false
  $startErr = ""
  try { $started = $p.Start() } catch { $startErr = $_.Exception.Message }
  if (-not $started) {
    $Results += [pscustomobject]@{ Server=$name; Status="FAIL"; Detail=("进程启动失败: " + $startErr); Tools=0; Responses=0; Noise=0; Exit=$null }
    continue
  }
  $sw = $p.StandardInput
  foreach ($line in $RpcLines) { $sw.WriteLine($line) }
  $sw.Flush()
  $sw.Close()
  $stdout = $p.StandardOutput.ReadToEnd()
  $stderr = $p.StandardError.ReadToEnd()
  $exited = $p.WaitForExit($TimeoutSec * 1000)
  if (-not $exited) { try { $p.Kill() } catch { } ; $stdout += ([Environment]::NewLine + "[qa-smoke] killed after " + $TimeoutSec + "s") }
  $exitCode = $null
  if ($exited) { $exitCode = $p.ExitCode }
  Set-Content -LiteralPath $logFile -Encoding UTF8 -Value @(
    ("SERVER " + $name + " exe=" + $exe),
    ("EXIT " + $exitCode),
    "--- STDOUT ---", $stdout,
    "--- STDERR ---", $stderr)

  $resp = @()
  $noise = @()
  $clean = ($stdout -replace "\r", "")
  foreach ($ln in ($clean -split "\n")) {
    $t = $ln.Trim()
    if (-not $t) { continue }
    if ($t.StartsWith("[qa-smoke]")) { continue }
    try { $resp += ($t | ConvertFrom-Json) } catch { $noise += $t }
  }
  $init = $resp | Where-Object { $_.id -eq 1 } | Select-Object -First 1
  $list = $resp | Where-Object { $_.id -eq 2 } | Select-Object -First 1
  $serverName = ""
  if ($init -and $init.result -and $init.result.serverInfo) { $serverName = [string]$init.result.serverInfo.name }
  $toolCount = 0
  if ($list -and $list.result -and $list.result.tools) { $toolCount = @($list.result.tools).Count }

  $problems = @()
  if (-not $exited) { $problems += "超时未退出" }
  elseif ($exitCode -ne 0) { $problems += ("退出码 " + $exitCode) }
  if ($noise.Count -gt 0) { $problems += ("stdout 非 JSON 行 " + $noise.Count) }
  if ($resp.Count -ne 2) { $problems += ("响应条数 " + $resp.Count + "，应为 2（notification 不得回包）") }
  if (-not $serverName) { $problems += "initialize 缺 result.serverInfo.name" }
  if ($toolCount -lt 1) { $problems += "tools/list 无 tools" }

  $status = "PASS"; $detail = ""
  if ($problems.Count -gt 0) { $status = "FAIL"; $detail = ($problems -join "; ") }
  $Results += [pscustomobject]@{ Server=$name; Status=$status; Detail=$detail; Tools=$toolCount; Responses=$resp.Count; Noise=$noise.Count; Exit=$exitCode }
  Write-Host ("SMOKE " + $name.PadRight(8) + " " + $status.PadRight(4) + " tools=" + $toolCount + " responses=" + $resp.Count + " noise=" + $noise.Count + " exit=" + $exitCode + $(if ($detail) { " | " + $detail } else { "" }))
  if ($status -eq "FAIL") { $resp | ForEach-Object { $_ | ConvertTo-Json -Depth 8 -Compress } | Select-Object -First 3 | ForEach-Object { Write-Host ("  RAW " + $_) } }
}

$fails = @($Results | Where-Object { $_.Status -eq "FAIL" })
$skips = @($Results | Where-Object { $_.Status -eq "SKIP" })
$passes = @($Results | Where-Object { $_.Status -eq "PASS" })
Write-Host ("SMOKE-SUMMARY total=" + $Results.Count + " pass=" + $passes.Count + " fail=" + $fails.Count + " skip=" + $skips.Count + " logdir=" + $LogRoot)
if ($fails.Count -gt 0) { exit 1 }
if ($skips.Count -gt 0) { exit 2 }
exit 0
