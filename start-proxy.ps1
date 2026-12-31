param(
    [switch]$Restart,
    [switch]$Stop
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$bunJs = Join-Path $root 'bun.js'
$pidFile = Join-Path $root 'proxy.pid'
$outLog = Join-Path $root 'proxy.log'
$errLog = Join-Path $root 'proxy.err.log'
$healthUrl = 'http://127.0.0.1:47821/health'

function Get-ProxyPid {
    if (Test-Path $pidFile) {
        $raw = (Get-Content -Path $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1)
        $parsed = 0
        if ($raw -and [int]::TryParse($raw.Trim(), [ref]$parsed)) {
            return $parsed
        }
    }
    return $null
}

function Test-Healthy {
    try {
        $response = Invoke-WebRequest -Uri $healthUrl -TimeoutSec 3 -UseBasicParsing
        return ($response.StatusCode -eq 200)
    } catch {
        return $false
    }
}

function Stop-Proxy {
    $proxyPid = Get-ProxyPid
    if ($proxyPid) {
        $process = Get-Process -Id $proxyPid -ErrorAction SilentlyContinue
        if ($process -and $process.ProcessName -like 'bun*') {
            Stop-Process -Id $proxyPid -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 400
        }
        Remove-Item -Path $pidFile -ErrorAction SilentlyContinue
    }
}

function Find-Bun {
    $candidates = @()
    if ($env:BUN_EXE) { $candidates += $env:BUN_EXE }
    if ($env:USERPROFILE) { $candidates += (Join-Path $env:USERPROFILE '.bun\bin\bun.exe') }
    $command = Get-Command bun -ErrorAction SilentlyContinue
    if ($command -and $command.Source) { $candidates += $command.Source }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path -LiteralPath $candidate)) {
            return $candidate
        }
    }
    throw 'Bun executable not found. Set BUN_EXE or install Bun 1.5.0.'
}

if ($Stop) {
    Stop-Proxy
    Write-Output 'opencode2api proxy stopped'
    exit 0
}

if ($Restart) {
    Stop-Proxy
} elseif (Test-Healthy) {
    $proxyPid = Get-ProxyPid
    if ($proxyPid) {
        Write-Output "opencode2api proxy already running (pid $proxyPid)"
    } else {
        Write-Output 'opencode2api proxy already running'
    }
    exit 0
}

$bun = Find-Bun
$env:PROXY_DEBUG = '1'
$process = Start-Process -FilePath $bun -ArgumentList 'bun.js' -WorkingDirectory $root `
    -RedirectStandardOutput $outLog -RedirectStandardError $errLog -WindowStyle Hidden -PassThru
Set-Content -Path $pidFile -Value $process.Id -Encoding ascii

for ($i = 0; $i -lt 30; $i++) {
    Start-Sleep -Milliseconds 300
    if (Test-Healthy) {
        Write-Output "opencode2api proxy started (pid $($process.Id)) at http://127.0.0.1:47821"
        exit 0
    }
    if ($process.HasExited) {
        break
    }
}

Write-Error 'opencode2api proxy failed to become healthy'
if (Test-Path $errLog) {
    Get-Content -Path $errLog -Tail 20
}
exit 1
