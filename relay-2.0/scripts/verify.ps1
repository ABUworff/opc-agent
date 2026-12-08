#!/usr/bin/env pwsh
# Relay 2.0 集成验收脚本（qa 席位）
# 用法：
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify.ps1                      # 全量：env + check + test + MCP 冒烟 + web build
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify.ps1 -SkipWeb              # 跳过 web
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify.ps1 -SkipTests            # 只编译 + MCP 冒烟
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\verify.ps1 -Only check,mcp-context
# 日志落 artifacts/verify-<时间戳>/；机器可读汇总 artifacts/verify-summary.json；
# 可读汇总 artifacts/verify-latest.txt；MCP 冒烟真实 JSON 片段 artifacts/mcp-smoke-latest.md。
# 注意：本机 ExecutionPolicy 禁止运行 .ps1，必须带 -ExecutionPolicy Bypass。
# 说明：SKIP 表示前置条件缺失（未跑），不计为通过；overall=PASS 要求所有已执行步骤 PASS 且无 SKIP。
[CmdletBinding()]
param(
    [string[]]$Only = @(),
    [switch]$SkipWeb,
    [switch]$SkipTests,
    [switch]$NoInstall,
    [string]$Label = ''
)

# -Only 允许逗号串（powershell -File 会把 a,b 当单个字符串）
$Only = @($Only | ForEach-Object { $_ -split ',' } | Where-Object { $_ })

$ErrorActionPreference = 'Continue'
$Root = Split-Path -Parent $PSScriptRoot
$Artifacts = Join-Path $Root 'artifacts'
New-Item -ItemType Directory -Force -Path $Artifacts | Out-Null
$Stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$RunName = 'verify-' + $Stamp
if ($Label) { $RunName = $RunName + '-' + $Label }
$RunDir = Join-Path $Artifacts $RunName
New-Item -ItemType Directory -Force -Path $RunDir | Out-Null
$Wrapper = Join-Path $Root 'tools\cargo-env.cmd'
$SummaryJson = Join-Path $Artifacts 'verify-summary.json'
$SummaryTxt = Join-Path $Artifacts 'verify-latest.txt'
$McpMd = Join-Path $Artifacts 'mcp-smoke-latest.md'
$StartedAt = Get-Date
$nl = [Environment]::NewLine
$utf8 = [System.Text.UTF8Encoding]::new($false)
$fence = (-join ([char]96, [char]96, [char]96))
$Results = [System.Collections.Generic.List[object]]::new()
$TestRows = [System.Collections.Generic.List[object]]::new()
$IgnoredNames = [System.Collections.Generic.List[string]]::new()
$ByCrate = [System.Collections.Generic.List[object]]::new()
$McpData = [ordered]@{}
$script:McpMdParts = [System.Collections.Generic.List[string]]::new()
$script:LastExit = 0

function Test-Step([string]$Name) {
    if ($Only.Count -eq 0) { return $true }
    return ($Only -contains $Name)
}

function Add-Result([string]$Name, [string]$Status, [int]$ExitCode, [string]$LogPath, [string]$Detail) {
    $Results.Add([pscustomobject]@{
        step = $Name
        status = $Status
        exitCode = $ExitCode
        log = $LogPath
        detail = $Detail
    })
    Write-Host ('RESULT ' + $Name.PadRight(16) + ' ' + $Status.PadRight(5) + ' exit=' + $ExitCode + ' | ' + $Detail)
}

function Invoke-Streaming([string]$FilePath, [string[]]$Arguments, [string]$WorkDir, [string]$LogPath) {
    New-Item -ItemType Directory -Force -Path (Split-Path -Parent $LogPath) | Out-Null
    $sw = [System.IO.StreamWriter]::new($LogPath, $false, [System.Text.UTF8Encoding]::new($false))
    $script:LastExit = 0
    $n = 0
    Push-Location $WorkDir
    try {
        & $FilePath @Arguments 2>&1 | ForEach-Object {
            $t = if ($_ -is [System.Management.Automation.ErrorRecord]) { $_.ToString() } else { [string]$_ }
            $sw.WriteLine($t)
            $n++
            if (($n % 20) -eq 0) { $sw.Flush() }
        }
        $script:LastExit = $LASTEXITCODE
    } catch {
        $sw.WriteLine('[verify] 执行异常: ' + $_.Exception.Message)
        $script:LastExit = 900
    } finally {
        Pop-Location
        $sw.Flush()
        $sw.Close()
    }
    return $script:LastExit
}

function Get-Errors([string]$LogPath, [int]$Max = 200) {
    $errs = [System.Collections.Generic.List[string]]::new()
    if (-not (Test-Path $LogPath)) { return $errs }
    $lines = [System.IO.File]::ReadAllLines($LogPath)
    for ($i = 0; $i -lt $lines.Length; $i++) {
        if ($lines[$i] -match '^error(\[[A-Za-z0-9]+\])?:') {
            $msg = $lines[$i]
            if (($i + 1) -lt $lines.Length -and $lines[$i + 1] -match '^\s+-->') {
                $msg = $msg + ' ' + $lines[$i + 1].Trim()
            }
            $errs.Add($msg)
            if ($errs.Count -ge $Max) { break }
        }
    }
    return $errs
}

function Get-TestRows([string]$LogPath) {
    $rows = [System.Collections.Generic.List[object]]::new()
    if (-not (Test-Path $LogPath)) { return $rows }
    $cur = '(unknown)'
    foreach ($line in [System.IO.File]::ReadLines($LogPath)) {
        if ($line -match '^\s+Running\s+(.+?)\s*\((.+?)\)\s*$') {
            $cur = $Matches[1] + ' [' + (Split-Path -Leaf $Matches[2]) + ']'
            continue
        }
        if ($line -match '^\s+Doc-tests\s+(.+?)\s*$') {
            $cur = 'doctests ' + $Matches[1]
            continue
        }
        if ($line -match '^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored') {
            $st = $Matches[1]
            $p = [int]$Matches[2]
            $f = [int]$Matches[3]
            $i = [int]$Matches[4]
            $rows.Add([pscustomobject]@{ target = $cur; status = $st; passed = $p; failed = $f; ignored = $i })
        }
    }
    return $rows
}

function Invoke-McpSmoke([string]$Name, [string]$BinaryName, [hashtable]$EnvVars) {
    $log = Join-Path $RunDir ($Name + '.log')
    $sep = [System.IO.Path]::DirectorySeparatorChar
    $exe = Join-Path $Root (Join-Path ('target' + $sep + 'debug') ($BinaryName + '.exe'))
    if (-not (Test-Path $exe)) {
        Add-Result $Name 'SKIP' 127 $log ('缺少二进制 ' + $exe + '（该 crate 未产出 ' + $BinaryName + '）')
        $script:McpMdParts.Add('## ' + $Name + ' — SKIP（缺少二进制 ' + $BinaryName + '.exe）')
        $McpData[$Name] = [pscustomobject]@{ status = 'SKIP'; reason = 'binary missing'; tools = @() }
        return
    }
    $initLine = '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2024-11-05","capabilities":{},"clientInfo":{"name":"qa-smoke","version":"1.0"}}}'
    $notifLine = '{"jsonrpc":"2.0","method":"notifications/initialized"}'
    $listLine = '{"jsonrpc":"2.0","id":2,"method":"tools/list"}'
    $psi = [System.Diagnostics.ProcessStartInfo]::new()
    $psi.FileName = $exe
    $psi.WorkingDirectory = $RunDir
    $psi.UseShellExecute = $false
    $psi.RedirectStandardInput = $true
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.StandardOutputEncoding = [System.Text.Encoding]::UTF8
    $psi.StandardErrorEncoding = [System.Text.Encoding]::UTF8
    $psi.CreateNoWindow = $true
    if ($EnvVars) { foreach ($k in $EnvVars.Keys) { $psi.EnvironmentVariables[$k] = [string]$EnvVars[$k] } }
    $p = [System.Diagnostics.Process]::Start($psi)
    $tOut = $p.StandardOutput.ReadToEndAsync()
    $tErr = $p.StandardError.ReadToEndAsync()
    $p.StandardInput.WriteLine($initLine)
    $p.StandardInput.WriteLine($notifLine)
    $p.StandardInput.WriteLine($listLine)
    $p.StandardInput.Close()
    $exited = $p.WaitForExit(30000)
    if (-not $exited) {
        try { $p.Kill() } catch { }
        $p.WaitForExit(5000) | Out-Null
    }
    $stdout = ''
    $stderr = ''
    if ($tOut.Wait(3000)) { $stdout = $tOut.Result }
    if ($tErr.Wait(3000)) { $stderr = $tErr.Result }
    $code = -1
    if ($exited) { $code = $p.ExitCode }
    $rawLines = @()
    $respList = [System.Collections.Generic.List[object]]::new()
    $noise = 0
    foreach ($line in ($stdout -split '(?:\r?\n)')) {
        $t = $line.Trim()
        if (-not $t) { continue }
        $rawLines += $t
        try {
            $o = $t | ConvertFrom-Json -ErrorAction Stop
            $respList.Add($o)
        } catch {
            $noise++
        }
    }
    $init = $null
    $list = $null
    foreach ($o in $respList) {
        if ($o.id -eq 1) { $init = $o }
        if ($o.id -eq 2) { $list = $o }
    }
    $tools = @()
    if ($list -and $list.result -and $list.result.tools) { $tools = @($list.result.tools) }
    $serverName = '?'
    $serverVersion = '?'
    if ($init -and $init.result -and $init.result.serverInfo) {
        $serverName = [string]$init.result.serverInfo.name
        $serverVersion = [string]$init.result.serverInfo.version
    }
    $toolNames = @()
    foreach ($t in $tools) { $toolNames += [string]$t.name }
    $ok = $exited -and ($code -eq 0) -and $init -and $list -and ($toolNames.Count -gt 0) -and ($respList.Count -eq 2) -and ($noise -eq 0)
    $status = 'FAIL'
    if ($ok) { $status = 'PASS' }
    $detail = 'tools=' + $toolNames.Count + ' server=' + $serverName + '/' + $serverVersion + ' responses=' + $respList.Count + ' noise=' + $noise + ' exit=' + $code
    if (-not $exited) { $detail = $detail + ' (30s 超时被 Kill)' }
    Add-Result $Name $status $code $log $detail
    $logText = 'exit=' + $exited + ' code=' + $code + $nl + '--- stdout ---' + $nl + $stdout + $nl + '--- stderr ---' + $nl + $stderr
    [System.IO.File]::WriteAllText($log, $logText, $utf8)
    $McpData[$Name] = [pscustomobject]@{
        status = $status
        server = $serverName + '/' + $serverVersion
        tools = $toolNames
        responses = $respList.Count
        noise = $noise
        exitCode = $code
    }
    $script:McpMdParts.Add('## ' + $Name + ' — ' + $status + '（tools=' + $toolNames.Count + '，server=' + $serverName + ' v' + $serverVersion + '）')
    $script:McpMdParts.Add('')
    $script:McpMdParts.Add('stdin 依次写入 initialize(id=1) -> notifications/initialized(无 id) -> tools/list(id=2)，关闭 stdin 等待退出。')
    $script:McpMdParts.Add('')
    $script:McpMdParts.Add('响应条数=' + $respList.Count + '，非 JSON 噪声行=' + $noise + '，exitCode=' + $code + '，超时=' + (-not $exited))
    $script:McpMdParts.Add('')
    $script:McpMdParts.Add('工具（' + $toolNames.Count + '）：' + (($toolNames | Select-Object -First 24) -join ', '))
    $script:McpMdParts.Add('')
    $script:McpMdParts.Add($fence + 'json')
    $shown = 0
    foreach ($l in $rawLines) {
        if ($shown -ge 2) { break }
        $s = $l
        if ($s.Length -gt 700) { $s = $s.Substring(0, 700) + ' ...(截断)' }
        $script:McpMdParts.Add($s)
        $shown++
    }
    $script:McpMdParts.Add($fence)
    $script:McpMdParts.Add('')
}

Write-Host ('VERIFY run=' + $RunName)
Write-Host ('root=' + $Root)

# ---------- 0. 环境 ----------
if (Test-Step 'env') {
    Write-Host 'START env'
    $log = Join-Path $RunDir 'env.log'
    $cargoLog = Join-Path $RunDir 'env-cargo.log'
    $rustcLog = Join-Path $RunDir 'env-rustc.log'
    $c1 = 127
    $c2 = 127
    if (Test-Path $Wrapper) {
        $c1 = Invoke-Streaming $Wrapper @('--version') $Root $cargoLog
    }
    $rustcExe = Join-Path $env:USERPROFILE '.cargo\bin\rustc.exe'
    if (-not (Test-Path $rustcExe)) { $rustcExe = 'rustc.exe' }
    $c2 = Invoke-Streaming $rustcExe @('--version') $Root $rustcLog
    $v1 = ''
    $v2 = ''
    if (Test-Path $cargoLog) { $v1 = (Get-Content $cargoLog -TotalCount 1) }
    if (Test-Path $rustcLog) { $v2 = (Get-Content $rustcLog -TotalCount 1) }
    $status = 'FAIL'
    if (($c1 -eq 0) -and ($c2 -eq 0)) { $status = 'PASS' }
    Add-Result 'env' $status ([int]$c1) $cargoLog (('cargo=' + $v1 + ' rustc=' + $v2))
}

# ---------- 1. cargo check ----------
if (Test-Step 'check') {
    Write-Host 'START check'
    $log = Join-Path $RunDir 'cargo-check.log'
    $code = Invoke-Streaming $Wrapper @('check', '--workspace', '--all-targets') $Root $log
    $errs = Get-Errors $log 200
    $status = 'FAIL'
    if ($code -eq 0) { $status = 'PASS' }
    $detail = 'errors=' + $errs.Count
    if ($errs.Count -gt 0) { $detail = $detail + ' first: ' + $errs[0] }
    if (Select-String -Path $log -Pattern 'Blocking waiting for file lock' -Quiet) { $detail = $detail + ' (等过 build 锁)' }
    Add-Result 'check' $status $code $log $detail
    $shown = 0
    foreach ($e in $errs) {
        if ($shown -ge 8) { break }
        Write-Host ('  ERR ' + $e)
        $shown++
    }
}

# ---------- 2. cargo test ----------
if (-not (Test-Step 'test')) {
} elseif ($SkipTests) {
    Add-Result 'test' 'INFO' 0 '' '按 -SkipTests 跳过（未跑，不计通过）'
} else {
    Write-Host 'START test'
    $log = Join-Path $RunDir 'cargo-test.log'
    $code = Invoke-Streaming $Wrapper @('test', '--workspace') $Root $log
    $rows = Get-TestRows $log
    foreach ($r in $rows) { $TestRows.Add($r) }
    $tp = 0
    $tf = 0
    $ti = 0
    foreach ($r in $rows) { $tp += $r.passed; $tf += $r.failed; $ti += $r.ignored }
    $status = 'FAIL'
    if (($code -eq 0) -and ($tf -eq 0) -and ($rows.Count -gt 0)) { $status = 'PASS' }
    Add-Result 'test' $status $code $log ('passed=' + $tp + ' failed=' + $tf + ' ignored=' + $ti + ' targets=' + $rows.Count)
    foreach ($r in $rows) {
        Write-Host ('  T ' + $r.target + ' ' + $r.status + ' p=' + $r.passed + ' f=' + $r.failed + ' i=' + $r.ignored)
    }
}

# ---------- 2b. 列出被 ignore 的测试名（信息项，不执行测试） ----------
if ((Test-Step 'test-ignored') -and (-not $SkipTests)) {
    Write-Host 'START test-ignored'
    $log = Join-Path $RunDir 'cargo-test-ignored-list.log'
    $code = Invoke-Streaming $Wrapper @('test', '--workspace', '--', '--ignored', '--list') $Root $log
    if (Test-Path $log) {
        foreach ($line in [System.IO.File]::ReadLines($log)) {
            if ($line -match '^(.+): test$') { $IgnoredNames.Add($Matches[1]) }
        }
    }
    Add-Result 'test-ignored' 'INFO' $code $log ('ignored-tests=' + $IgnoredNames.Count)
}

# ---------- 2c. 每 crate 测试计数（报告 §4.1 数据源） ----------
if ((Test-Step 'test-by-crate') -and (-not $SkipTests)) {
    Write-Host 'START test-by-crate'
    $log = Join-Path $RunDir 'cargo-test-by-crate.log'
    $sw = [System.IO.StreamWriter]::new($log, $false, $utf8)
    $meta = (& $Wrapper 'metadata' '--no-deps' '--format-version' '1' 2>$null) -join ' '
    $pkgNames = @()
    try { $pkgNames = @((($meta | ConvertFrom-Json).packages) | ForEach-Object { $_.name }) } catch { }
    $sw.WriteLine('# packages=' + $pkgNames.Count)
    foreach ($pkg in $pkgNames) {
        $out = @(& $Wrapper 'test' '-p' $pkg 2>&1)
        $pc = $LASTEXITCODE
        $sw.WriteLine('=== ' + $pkg + ' exit=' + $pc + ' ===')
        $tp = 0; $tf = 0; $ti = 0; $tg = 0
        foreach ($ln in $out) {
            $s = [string]$ln
            $sw.WriteLine($s)
            if ($s -match '^test result: (ok|FAILED)\. (\d+) passed; (\d+) failed; (\d+) ignored') {
                $tp += [int]$Matches[2]; $tf += [int]$Matches[3]; $ti += [int]$Matches[4]; $tg++
            }
        }
        $ByCrate.Add([pscustomobject]@{ crate=$pkg; passed=$tp; failed=$tf; ignored=$ti; targets=$tg; exit=$pc })
        Write-Host ('  C ' + $pkg.PadRight(16) + ' passed=' + $tp + ' failed=' + $tf + ' ignored=' + $ti)
    }
    $sw.Close()
    $bad = @($ByCrate | Where-Object { $_.exit -ne 0 -or $_.failed -gt 0 })
    $status = 'PASS'
    if ($bad.Count -gt 0) { $status = 'FAIL' }
    Add-Result 'test-by-crate' $status 0 $log ('crates=' + $ByCrate.Count + ' bad=' + $bad.Count)
}

# ---------- 3. 构建 MCP 服务二进制 ----------
if (Test-Step 'build-bins') {
    Write-Host 'START build-bins'
    $log = Join-Path $RunDir 'cargo-build-bins.log'
    $code = Invoke-Streaming $Wrapper @('build', '--workspace', '--bins') $Root $log
    $errs = Get-Errors $log 20
    $status = 'FAIL'
    if ($code -eq 0) { $status = 'PASS' }
    $detail = 'errors=' + $errs.Count
    if ($errs.Count -gt 0) { $detail = $detail + ' first: ' + $errs[0] } else { $detail = 'bins 构建完成' }
    Add-Result 'build-bins' $status $code $log $detail
}

# ---------- 4. MCP 冒烟：context / office / cu ----------
if (Test-Step 'mcp-context') {
    Write-Host 'START mcp-context'
    $ctxState = Join-Path $RunDir 'context-state.json'
    Invoke-McpSmoke 'mcp-context' 'context-server' @{ RELAY_CONTEXT_STATE = $ctxState }
}
if (Test-Step 'mcp-office') {
    Write-Host 'START mcp-office'
    $officeRoot = Join-Path $RunDir 'office-docs'
    New-Item -ItemType Directory -Force -Path $officeRoot | Out-Null
    Invoke-McpSmoke 'mcp-office' 'office-server' @{ WOPI_ROOT = $officeRoot; WOPI_PROOF_KEY = 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA='; WOPI_PUBLIC_URL = 'http://127.0.0.1:8080' }
}
if (Test-Step 'mcp-cu') {
    Write-Host 'START mcp-cu'
    Invoke-McpSmoke 'mcp-cu' 'cu-server' @{}
}

# ---------- 5. web build ----------
if ((-not (Test-Step 'web-build')) -or $SkipWeb) {
    if ($SkipWeb) { Add-Result 'web-build' 'INFO' 0 '' '按 -SkipWeb 跳过（未跑，不计通过）' }
} else {
    $web = Join-Path $Root 'web'
    $log = Join-Path $RunDir 'web-build.log'
    if (-not (Test-Path (Join-Path $web 'package.json'))) {
        Add-Result 'web-build' 'SKIP' 127 $log 'web/package.json 缺失'
    } else {
        # 本机 npm 是 DSH shim（无独立 npm-cli.js，直接报错）；优先用 pnpm（11.7.0，web/pnpm-lock.yaml）
        $npmCmd = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
        $installArgs = @('install', '--frozen-lockfile')
        if (-not $npmCmd) {
            $npmCmd = Get-Command npm.cmd -ErrorAction SilentlyContinue
            $installArgs = @('install', '--no-package-lock', '--no-audit', '--no-fund')
        }
        if (-not $npmCmd) {
            Add-Result 'web-build' 'SKIP' 127 $log 'PATH 中找不到 pnpm.cmd/npm.cmd'
        } else {
            $nm = Join-Path $web 'node_modules'
            if (-not (Test-Path $nm)) {
                if ($NoInstall) {
                    Add-Result 'web-build' 'SKIP' 127 $log 'node_modules 缺失且指定 -NoInstall'
                } else {
                    Write-Host 'START web-install'
                    $ilog = Join-Path $RunDir 'web-install.log'
                    $icode = Invoke-Streaming $npmCmd.Source $installArgs $web $ilog
                    $ist = 'FAIL'
                    if ($icode -eq 0) { $ist = 'PASS' }
                    Add-Result 'web-install' $ist $icode $ilog ($npmCmd.Name + ' install exit=' + $icode)
                }
            }
            if ((Test-Path $nm) -or (Test-Path (Join-Path $web 'node_modules'))) {
                Write-Host 'START web-build'
                $code = Invoke-Streaming $npmCmd.Source @('run', 'build') $web $log
                $dist = Join-Path $web 'dist'
                $sizes = @()
                if (Test-Path $log) {
                    foreach ($line in [System.IO.File]::ReadLines($log)) {
                        if ($line -match 'dist[\\/]assets[\\/]\S+') { $sizes += $line.Trim() }
                    }
                }
                $status = 'FAIL'
                if (($code -eq 0) -and (Test-Path $dist)) { $status = 'PASS' }
                $detail = 'dist=' + (Test-Path $dist) + ' bundleLines=' + $sizes.Count
                if ($sizes.Count -gt 0) { $detail = $detail + ' e.g. ' + $sizes[0] }
                Add-Result 'web-build' $status $code $log $detail
            } elseif (-not $NoInstall) {
                Add-Result 'web-build' 'SKIP' 127 $log 'node_modules 未安装成功，未执行 build'
            }
        }
    }
}

# ---------- 6. web 测试（vitest run） ----------
if ((-not (Test-Step 'web-test')) -or $SkipWeb) {
    if ($SkipWeb) { Add-Result 'web-test' 'INFO' 0 '' '按 -SkipWeb 跳过（未跑，不计通过）' }
} else {
    $web = Join-Path $Root 'web'
    $log = Join-Path $RunDir 'web-test.log'
    if (-not (Test-Path (Join-Path $web 'node_modules'))) {
        Add-Result 'web-test' 'SKIP' 127 $log 'web/node_modules 缺失（先跑 web-install）'
    } else {
        $pnpm = Get-Command pnpm.cmd -ErrorAction SilentlyContinue
        if (-not $pnpm) { $pnpm = Get-Command npm.cmd -ErrorAction SilentlyContinue }
        if (-not $pnpm) {
            Add-Result 'web-test' 'SKIP' 127 $log 'PATH 中找不到 pnpm.cmd/npm.cmd'
        } else {
            Write-Host 'START web-test'
            $code = Invoke-Streaming $pnpm.Source @('run', 'test') $web $log
            $vitest = ''
            $files = ''
            if (Test-Path $log) {
                foreach ($line in [System.IO.File]::ReadLines($log)) {
                    if ($line -match 'Tests[ ]+([0-9]+ passed.*)$') { $vitest = $line.Trim() }
                    if ($line -match 'Test Files[ ]+([0-9]+ passed.*)$') { $files = $line.Trim() }
                }
            }
            $status = 'FAIL'
            if ($code -eq 0 -and $vitest -match 'passed') { $status = 'PASS' }
            Add-Result 'web-test' $status $code $log ($files + ' | ' + $vitest)
        }
    }
}

# ---------- 7. relay doctor（三条 MCP 链路真实握手） ----------
if (Test-Step 'relay-doctor') {
    Write-Host 'START relay-doctor'
    $log = Join-Path $RunDir 'relay-doctor.log'
    $relay = Join-Path $Root 'target\debug\relay.exe'
    if (-not (Test-Path $relay)) {
        Add-Result 'relay-doctor' 'SKIP' 127 $log ('缺少二进制 ' + $relay)
    } else {
        $code = Invoke-Streaming $relay @('doctor') $Root $log
        $okCount = 0
        $badCount = 0
        if (Test-Path $log) {
            foreach ($line in [System.IO.File]::ReadLines($log)) {
                if ($line -match '^\[ok\s*\]') { $okCount++ }
                if ($line -match '^\[(fail|error|x)') { $badCount++ }
            }
        }
        $status = 'FAIL'
        if (($code -eq 0) -and ($okCount -eq 3) -and ($badCount -eq 0)) { $status = 'PASS' }
        Add-Result 'relay-doctor' $status $code $log ('ok=' + $okCount + ' fail=' + $badCount)
    }
}

# ---------- 8. HTTP 真实复核（relay serve + 三个 GET） ----------
if (Test-Step 'http-smoke') {
    Write-Host 'START http-smoke'
    $log = Join-Path $RunDir 'http-smoke.log'
    $relay = Join-Path $Root 'target\debug\relay.exe'
    if (-not (Test-Path $relay)) {
        Add-Result 'http-smoke' 'SKIP' 127 $log ('缺少二进制 ' + $relay)
    } else {
        $port = 18081
        foreach ($cand in @(18081, 18082, 18083)) {
            $busy = $false
            try { $l = [System.Net.Sockets.TcpListener]::new([System.Net.IPAddress]::Loopback, $cand); $l.Start(); $l.Stop() } catch { $busy = $true }
            if (-not $busy) { $port = $cand; break }
        }
        $srvOut = Join-Path $RunDir 'relay-serve.out.log'
        $srvErr = Join-Path $RunDir 'relay-serve.err.log'
        $sp = $null
        try {
            $sp = Start-Process -FilePath $relay -ArgumentList @('serve', '--addr', ('127.0.0.1:' + $port)) -WorkingDirectory $Root -RedirectStandardOutput $srvOut -RedirectStandardError $srvErr -WindowStyle Hidden -PassThru
        } catch {
            [System.IO.File]::WriteAllText($log, 'start failed: ' + $_.Exception.Message + $nl, $utf8)
        }
        $up = $false
        if ($sp) {
            for ($i = 0; $i -lt 40; $i++) {
                Start-Sleep -Milliseconds 250
                try {
                    $r0 = Invoke-WebRequest -UseBasicParsing -Uri ('http://127.0.0.1:' + $port + '/health') -TimeoutSec 2
                    if ($r0.StatusCode -eq 200) { $up = $true; break }
                } catch { }
            }
        }
        $parts = [System.Collections.Generic.List[string]]::new()
        $parts.Add('relay serve --addr 127.0.0.1:' + $port + ' up=' + $up + ' pid=' + $(if ($sp) { $sp.Id } else { -1 }))
        $all200 = $up
        foreach ($ep in @('/health', '/api/context/status', '/api/office/files')) {
            $st = -1
            $body = ''
            if ($up) {
                try {
                    $resp = Invoke-WebRequest -UseBasicParsing -Uri ('http://127.0.0.1:' + $port + $ep) -TimeoutSec 5
                    $st = [int]$resp.StatusCode
                    $body = [string]$resp.Content
                } catch {
                    $st = -2
                    $body = 'request failed: ' + $_.Exception.Message
                }
            }
            if ($st -ne 200) { $all200 = $false }
            if ($body.Length -gt 600) { $body = $body.Substring(0, 600) + ' ...(截断)' }
            $parts.Add('GET ' + $ep + ' -> ' + $st + ' body=' + $body)
        }
        if ($sp -and -not $sp.HasExited) {
            try { Stop-Process -Id $sp.Id -Force -ErrorAction Stop; $parts.Add('serve killed pid=' + $sp.Id); try { $sp.WaitForExit(3000) | Out-Null } catch { } } catch { $parts.Add('kill failed: ' + $_.Exception.Message) }
        }
        $tail = ''
        if (Test-Path $srvErr) {
            try {
                $fsr = [System.IO.File]::Open($srvErr, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
                $sr = [System.IO.StreamReader]::new($fsr)
                $tail = [string]$sr.ReadToEnd()
                $sr.Close(); $fsr.Close()
            } catch { $tail = '(stderr 读取失败: ' + $_.Exception.Message + ')' }
            if ($tail.Length -gt 800) { $tail = $tail.Substring(0, 800) }
        }
        $parts.Add('--- serve stderr tail ---' + $nl + $tail)
        [System.IO.File]::WriteAllText($log, ($parts.ToArray() -join $nl) + $nl, $utf8)
        $status = 'FAIL'
        if ($all200) { $status = 'PASS' }
        Add-Result 'http-smoke' $status 0 $log ('port=' + $port + ' endpoints200=' + $all200)
        if (Test-Path $log) { foreach ($l in [System.IO.File]::ReadLines($log)) { if ($l -match '^GET ') { Write-Host ('  ' + $l) } } }
    }
}

# ---------- 汇总 ----------
$Finished = Get-Date
$pass = @($Results | Where-Object { $_.status -eq 'PASS' }).Count
$fail = @($Results | Where-Object { $_.status -eq 'FAIL' }).Count
$skip = @($Results | Where-Object { $_.status -eq 'SKIP' }).Count
$info = @($Results | Where-Object { $_.status -eq 'INFO' }).Count
$testsPassed = 0
$testsFailed = 0
$testsIgnored = 0
foreach ($r in $TestRows) { $testsPassed += $r.passed; $testsFailed += $r.failed; $testsIgnored += $r.ignored }
$overall = 'FAIL'
if (($fail -eq 0) -and ($skip -eq 0) -and ($pass -gt 0)) { $overall = 'PASS' }

$lines = [System.Collections.Generic.List[string]]::new()
$lines.Add('VERIFY ' + $RunName + ' overall=' + $overall + ' pass=' + $pass + ' fail=' + $fail + ' skip=' + $skip + ' info=' + $info + ' duration=' + [int]($Finished - $StartedAt).TotalSeconds + 's')
foreach ($r in $Results) {
    $lines.Add('STEP ' + $r.step + ' ' + $r.status + ' exit=' + $r.exitCode + ' | ' + $r.detail)
}
$lines.Add('TESTS passed=' + $testsPassed + ' failed=' + $testsFailed + ' ignored=' + $testsIgnored)
foreach ($r in $TestRows) {
    $lines.Add('TESTSRC ' + $r.target + ' ' + $r.status + ' p=' + $r.passed + ' f=' + $r.failed + ' i=' + $r.ignored)
}
foreach ($n in $IgnoredNames) { $lines.Add('IGNORED ' + $n) }
$lines.Add('LOGDIR ' + $RunDir)

$summary = [ordered]@{
    generatedAt = $Finished.ToString('o')
    run = $RunName
    root = $Root
    overall = $overall
    pass = $pass
    fail = $fail
    skip = $skip
    info = $info
    durationSec = [int]($Finished - $StartedAt).TotalSeconds
    steps = @($Results)
    tests = [ordered]@{
        passed = $testsPassed
        failed = $testsFailed
        ignored = $testsIgnored
        targets = @($TestRows)
    }
    ignoredTests = @($IgnoredNames)
    byCrate = @($ByCrate)
    mcp = $McpData
}
[System.IO.File]::WriteAllText($SummaryJson, ($summary | ConvertTo-Json -Depth 10), $utf8)
$text = $lines.ToArray() -join $nl
[System.IO.File]::WriteAllText($SummaryTxt, ($text + $nl), $utf8)
if ($script:McpMdParts.Count -gt 0) {
    $md = '# Relay 2.0 MCP 冒烟真实输出（' + $Finished.ToString('yyyy-MM-dd HH:mm:ss') + '）' + $nl + $nl + ($script:McpMdParts.ToArray() -join $nl)
    [System.IO.File]::WriteAllText($McpMd, ($md + $nl), $utf8)
}
# 只保留最近 3 次 verify-* 运行目录（Lead 要求，避免占满磁盘）
try {
    $runs = @(Get-ChildItem -LiteralPath $Artifacts -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'verify-*' } | Sort-Object LastWriteTime -Descending)
    if ($runs.Count -gt 3) { $runs | Select-Object -Skip 3 | ForEach-Object { Remove-Item -LiteralPath $_.FullName -Recurse -Force -ErrorAction SilentlyContinue } }
} catch { }

Write-Host $text
if ($overall -eq 'PASS') { exit 0 }
exit 1
