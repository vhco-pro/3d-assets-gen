<#
.SYNOPSIS
    Asset Studio self-healing background service on Windows (current user, no admin required).

.DESCRIPTION
    ensure     (default) Start Asset Studio if it is not healthy on loopback, optionally verify
               the `tailscale serve` mapping when TAILSCALE_HTTPS_PORT is configured, and keep
               `cloudflared` running when CLOUDFLARE_TUNNEL_TOKEN is configured. Idempotent.
    status     Show API health, ComfyUI status, config path, tailnet mapping, cloudflared,
               scheduled task state, and log folder.
    stop       Stop Asset Studio (and cloudflared if started by this service).
    restart    stop + ensure.
    install    Register the scheduled task "Asset Studio service" (current user, no admin):
               starts at sign-in (+30 s) and runs every 5 minutes as a watchdog. Runs ensure
               unless -RegisterOnly is set.
    uninstall  Remove the scheduled task, stop Asset Studio and cloudflared, and remove this
               service's tailnet mapping if configured.

    Optional settings can be placed in %LOCALAPPDATA%\AssetStudio\service.env (or repo .env):
      ASSET_STUDIO_PORT=8790
      TAILSCALE_HTTPS_PORT=8443
      CLOUDFLARE_TUNNEL_TOKEN=...

.EXAMPLE
    .\scripts\windows\service.ps1
    .\scripts\windows\service.ps1 status
    .\scripts\windows\service.ps1 install
#>
param(
    [ValidateSet('ensure', 'status', 'stop', 'restart', 'install', 'uninstall')]
    [string]$Action = 'ensure',
    [switch]$Force,
    [switch]$Quiet,
    [switch]$RegisterOnly
)

$ErrorActionPreference = 'Continue'

$TaskName = 'Asset Studio service'
$DataRoot = Join-Path $env:LOCALAPPDATA 'AssetStudio'
$ConfigPath = Join-Path $DataRoot 'config.yaml'
$LogDir = Join-Path $DataRoot 'logs'
$LogFile = Join-Path $LogDir 'service.log'
$OutLog = Join-Path $LogDir 'server.out.log'
$ErrLog = Join-Path $LogDir 'server.err.log'
$PidFile = Join-Path $LogDir 'server.pid'
$CfPidFile = Join-Path $LogDir 'cloudflared.pid'
$StateFile = Join-Path $LogDir 'service.state.json'

New-Item -ItemType Directory -Force $LogDir | Out-Null

function Write-Log([string]$Msg, [string]$Level = 'INFO') {
    $line = "{0}  {1,-5} {2}" -f (Get-Date -Format s), $Level, $Msg
    Add-Content -Path $LogFile -Value $line -Encoding utf8
    if (-not $Quiet) {
        $color = @{ INFO = 'Gray'; OK = 'Green'; WARN = 'Yellow'; ERROR = 'Red' }[$Level]
        Write-Host $line -ForegroundColor $color
    }
}

function Read-EnvFile([string]$Path) {
    $cfg = @{}
    if ($Path -and (Test-Path $Path)) {
        foreach ($line in Get-Content $Path -Encoding utf8) {
            if ($line -match '^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)\s*$') {
                $cfg[$Matches[1].ToUpper()] = $Matches[2].Trim().Trim('"').Trim("'")
            }
        }
    }
    return $cfg
}

function Get-RepoRoot {
    $parent = Split-Path -Parent $PSScriptRoot
    if ($parent) {
        $grandparent = Split-Path -Parent $parent
        if ($grandparent -and (Test-Path (Join-Path $grandparent 'app\server\main.ts'))) {
            return $grandparent
        }
    }
    return $null
}

$RepoRoot = Get-RepoRoot
$EnvCfg = @{}
if ($RepoRoot) {
    $repoEnv = Read-EnvFile (Join-Path $RepoRoot '.env')
    foreach ($k in $repoEnv.Keys) { $EnvCfg[$k] = $repoEnv[$k] }
}
$userEnv = Read-EnvFile (Join-Path $DataRoot 'service.env')
foreach ($k in $userEnv.Keys) { $EnvCfg[$k] = $userEnv[$k] }

function Get-ConfiguredPort {
    if ($EnvCfg.ASSET_STUDIO_PORT) { return [int]$EnvCfg.ASSET_STUDIO_PORT }
    if ($EnvCfg.PORT) { return [int]$EnvCfg.PORT }
    if (Test-Path $ConfigPath) {
        foreach ($line in Get-Content $ConfigPath -Encoding utf8) {
            if ($line -match '^\s*listen:\s*["'']?[^:\s"'']+:(\d+)["'']?') {
                return [int]$Matches[1]
            }
        }
    }
    return 8790
}

$Port = Get-ConfiguredPort
$Target = "http://127.0.0.1:$Port"
$TsPort = if ($EnvCfg.TAILSCALE_HTTPS_PORT) { [int]$EnvCfg.TAILSCALE_HTTPS_PORT } else { 0 }
$CfTunnelToken = if ($EnvCfg.CLOUDFLARE_TUNNEL_TOKEN) { $EnvCfg.CLOUDFLARE_TUNNEL_TOKEN } else { '' }

function Resolve-ServerCommand {
    $installedExe = Join-Path $PSScriptRoot 'asset-studio.exe'
    if (Test-Path $installedExe) {
        return @{ File = $installedExe; Args = @('serve', '--desktop', '--no-open'); WorkDir = $PSScriptRoot }
    }
    if ($RepoRoot) {
        $distExe = Join-Path $RepoRoot 'dist\asset-studio.exe'
        if (Test-Path $distExe) {
            return @{ File = $distExe; Args = @('serve', '--desktop', '--no-open'); WorkDir = $RepoRoot }
        }
        $bunCmd = Get-Command bun -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source
        if (-not $bunCmd) {
            $userBun = Join-Path $env:USERPROFILE '.bun\bin\bun.exe'
            if (Test-Path $userBun) { $bunCmd = $userBun }
        }
        if ($bunCmd) {
            return @{ File = $bunCmd; Args = @((Join-Path $RepoRoot 'app\server\main.ts'), 'serve', '--desktop', '--no-open'); WorkDir = $RepoRoot }
        }
    }
    return $null
}

function Get-Health {
    try {
        $h = Invoke-RestMethod -Uri "$Target/api/health" -TimeoutSec 3
        if ($null -ne $h.comfyui) { return $h }
    } catch {}
    return $null
}

function Get-PortOwner([int]$LocalPort) {
    try {
        $conn = Get-NetTCPConnection -LocalPort $LocalPort -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($conn) {
            $proc = Get-Process -Id $conn.OwningProcess -ErrorAction SilentlyContinue
            return [pscustomobject]@{ Pid = $conn.OwningProcess; Name = if ($proc) { $proc.ProcessName } else { 'unknown' } }
        }
    } catch {}
    return $null
}

function Save-State([hashtable]$State) {
    $State | ConvertTo-Json | Set-Content -Path $StateFile -Encoding utf8
}

function Start-Studio {
    $health = Get-Health
    if ($health) {
        Write-Log "Asset Studio already healthy at $Target (comfyui=$($health.comfyui))" 'OK'
        return $true
    }
    $cmd = Resolve-ServerCommand
    if (-not $cmd) {
        Write-Log 'Could not find asset-studio.exe or bun to launch Asset Studio.' 'ERROR'
        return $false
    }
    Write-Log "Starting Asset Studio ($($cmd.File))..."
    $proc = Start-Process -FilePath $cmd.File -ArgumentList $cmd.Args -WorkingDirectory $cmd.WorkDir `
        -WindowStyle Hidden -RedirectStandardOutput $OutLog -RedirectStandardError $ErrLog -PassThru
    Set-Content -Path $PidFile -Value $proc.Id -Encoding ascii

    $deadline = (Get-Date).AddSeconds(20)
    while ((Get-Date) -lt $deadline) {
        Start-Sleep -Milliseconds 300
        if ($proc.HasExited) {
            Write-Log "Asset Studio exited immediately with code $($proc.ExitCode). Check $ErrLog" 'ERROR'
            return $false
        }
        $health = Get-Health
        if ($health) {
            Save-State @{ pid = $proc.Id; target = $Target; startedAt = (Get-Date -Format o) }
            Write-Log "Asset Studio started (pid $($proc.Id)) at $Target (comfyui=$($health.comfyui))" 'OK'
            return $true
        }
    }
    Write-Log "Asset Studio did not answer $Target/api/health within 20 seconds." 'ERROR'
    return $false
}

function Stop-Studio {
    $stopped = $false
    if (Test-Path $PidFile) {
        $savedPid = (Get-Content $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
        if ($savedPid -match '^\d+$') {
            $proc = Get-Process -Id ([int]$savedPid) -ErrorAction SilentlyContinue
            if ($proc) {
                Stop-Process -Id $proc.Id -Force -ErrorAction SilentlyContinue
                Write-Log "Stopped Asset Studio (pid $($proc.Id))" 'OK'
                $stopped = $true
            }
        }
        Remove-Item $PidFile -Force -ErrorAction SilentlyContinue
    }
    $owner = Get-PortOwner $Port
    if ($owner -and ($owner.Name -match 'asset-studio|bun')) {
        Stop-Process -Id $owner.Pid -Force -ErrorAction SilentlyContinue
        Write-Log "Stopped listener $($owner.Name)/$($owner.Pid) on port $Port" 'OK'
        $stopped = $true
    }
    if (-not $stopped) {
        Write-Log 'Asset Studio is not running.'
    }
    return $true
}

function Get-TailscaleExe {
    $c = Get-Command tailscale -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    $p = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe'
    if (Test-Path $p) { return $p }
    return $null
}

function Get-TailnetInfo {
    $exe = Get-TailscaleExe
    if (-not $exe) { return $null }
    try {
        $raw = & $exe status --json 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $raw) { return $null }
        $st = $raw | ConvertFrom-Json
        $dns = if ($st.Self -and $st.Self.DNSName) { $st.Self.DNSName.TrimEnd('.') } else { '' }
        return [pscustomobject]@{
            Exe     = $exe
            Running = ($st.BackendState -eq 'Running')
            Dns     = $dns
        }
    } catch { return $null }
}

function Get-ServeProxy($Ts) {
    if (-not $Ts -or $TsPort -le 0) { return $null }
    try {
        $raw = & $Ts.Exe serve status --json 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $raw) { return $null }
        $cfg = $raw | ConvertFrom-Json
        $key = "$($Ts.Dns):$TsPort"
        if ($cfg.Web -and $cfg.Web.$key -and $cfg.Web.$key.Handlers -and $cfg.Web.$key.Handlers.'/') {
            return $cfg.Web.$key.Handlers.'/'.Proxy
        }
    } catch {}
    return $null
}

function Confirm-TailscaleServe {
    if ($TsPort -le 0) { return $true }
    $ts = Get-TailnetInfo
    if (-not $ts -or -not $ts.Running) {
        Write-Log 'TAILSCALE_HTTPS_PORT is set, but Tailscale is not connected.' 'WARN'
        return $false
    }
    $current = Get-ServeProxy $ts
    if ($current -and $current -ne $Target -and -not $Force) {
        Write-Log "Tailnet port :$TsPort already proxies $current (refusing overwrite without -Force)." 'ERROR'
        return $false
    }
    if ($current -ne $Target) {
        & $ts.Exe serve --bg "--https=$TsPort" $Target 2>&1 | Out-Null
        if ($LASTEXITCODE -ne 0) {
            Write-Log "Failed to apply tailscale serve on :$TsPort -> $Target" 'ERROR'
            return $false
        }
        Write-Log "Published tailnet HTTPS :$TsPort -> $Target" 'OK'
    }
    $url = if ($TsPort -eq 443) { "https://$($ts.Dns)/api/health" } else { "https://$($ts.Dns):$TsPort/api/health" }
    try {
        $r = Invoke-WebRequest -Uri $url -UseBasicParsing -TimeoutSec 5
        if ($r.StatusCode -eq 200) {
            Write-Log "Tailnet E2E check OK ($url)" 'OK'
            return $true
        }
    } catch {
        Write-Log "Tailnet E2E check failed for $url" 'WARN'
    }
    return $false
}

function Get-CloudflaredExe {
    $c = Get-Command cloudflared -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    $candidates = @(
        (Join-Path $env:ProgramFiles 'cloudflared\cloudflared.exe'),
        (Join-Path ${env:ProgramFiles(x86)} 'cloudflared\cloudflared.exe'),
        (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\cloudflared.exe')
    )
    foreach ($p in $candidates) {
        if ($p -and (Test-Path $p)) { return $p }
    }
    return $null
}

function Get-RunningCloudflaredPid {
    if (Test-Path $CfPidFile) {
        $p = (Get-Content $CfPidFile -ErrorAction SilentlyContinue | Select-Object -First 1).Trim()
        if ($p -match '^\d+$') {
            $proc = Get-Process -Id ([int]$p) -ErrorAction SilentlyContinue
            if ($proc -and $proc.ProcessName -eq 'cloudflared') { return $proc.Id }
        }
    }
    return $null
}

function Confirm-Cloudflared {
    if (-not $CfTunnelToken) { return $true }
    $existing = Get-RunningCloudflaredPid
    if ($existing) {
        Write-Log "cloudflared already running (pid $existing)" 'OK'
        return $true
    }
    $exe = Get-CloudflaredExe
    if (-not $exe) {
        Write-Log 'CLOUDFLARE_TUNNEL_TOKEN is set, but cloudflared.exe was not found.' 'WARN'
        return $false
    }
    $cfOut = Join-Path $LogDir 'cloudflared.out.log'
    $cfErr = Join-Path $LogDir 'cloudflared.err.log'
    $prevToken = $env:TUNNEL_TOKEN
    try {
        $env:TUNNEL_TOKEN = $CfTunnelToken
        $proc = Start-Process -FilePath $exe -ArgumentList 'tunnel', '--no-autoupdate', 'run' `
            -WindowStyle Hidden -RedirectStandardOutput $cfOut -RedirectStandardError $cfErr -PassThru
        Set-Content -Path $CfPidFile -Value $proc.Id -Encoding ascii
        Write-Log "Started cloudflared (pid $($proc.Id))" 'OK'
        return $true
    } finally {
        $env:TUNNEL_TOKEN = $prevToken
    }
}

function Stop-Cloudflared {
    $cfPid = Get-RunningCloudflaredPid
    if ($cfPid) {
        Stop-Process -Id $cfPid -Force -ErrorAction SilentlyContinue
        Write-Log "Stopped cloudflared (pid $cfPid)" 'OK'
    }
    Remove-Item $CfPidFile -Force -ErrorAction SilentlyContinue
    return $true
}

function Install-Task {
    $scriptPath = $PSCommandPath
    $argLine = "-NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$scriptPath`" -Action ensure -Quiet"
    $taskAction = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument $argLine -WorkingDirectory $PSScriptRoot

    $logonTrigger = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
    $logonTrigger.Delay = 'PT30S'

    $watchdogTrigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) `
        -RepetitionInterval (New-TimeSpan -Minutes 5) -RepetitionDuration (New-TimeSpan -Days 3650)

    $settings = New-ScheduledTaskSettingsSet `
        -AllowStartIfOnBatteries `
        -DontStopIfGoingOnBatteries `
        -StartWhenAvailable `
        -MultipleInstances IgnoreNew `
        -ExecutionTimeLimit (New-TimeSpan -Minutes 2)

    try {
        Register-ScheduledTask -TaskName $TaskName -Action $taskAction `
            -Trigger @($logonTrigger, $watchdogTrigger) -Settings $settings -Force | Out-Null
        Write-Log "Installed scheduled task '$TaskName' (sign-in + 5 min watchdog, no admin required)." 'OK'
        return $true
    } catch {
        Write-Log "Failed to register scheduled task '$TaskName': $($_.Exception.Message)" 'ERROR'
        return $false
    }
}

function Show-Status {
    $health = Get-Health
    $owner = Get-PortOwner $Port
    $ts = if ($TsPort -gt 0) { Get-TailnetInfo } else { $null }
    $proxy = if ($ts) { Get-ServeProxy $ts } else { $null }
    $cfPid = Get-RunningCloudflaredPid
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $info = if ($task) { Get-ScheduledTaskInfo -TaskName $TaskName -ErrorAction SilentlyContinue } else { $null }

    [pscustomobject][ordered]@{
        'API'            = "$Target  healthy=$($null -ne $health)  comfyui=$(if ($health) { $health.comfyui } else { '-' })  listener=$(if ($owner) { "$($owner.Name)/$($owner.Pid)" } else { 'none' })"
        'Config'         = "$ConfigPath  exists=$(Test-Path $ConfigPath)"
        'Tailscale'      = if ($TsPort -le 0) { 'not configured (set TAILSCALE_HTTPS_PORT in service.env)' } elseif ($ts) { "connected=$($ts.Running)  https://$($ts.Dns):$TsPort  proxy=$(if ($proxy) { $proxy } else { 'none' })" } else { 'tailscale not available' }
        'Cloudflared'    = if (-not $CfTunnelToken) { 'not configured' } elseif ($cfPid) { "running (pid $cfPid)" } else { 'STOPPED' }
        'Scheduled task' = if ($task) { "$($task.State), last run $($info.LastRunTime) result $($info.LastTaskResult), next $($info.NextRunTime)" } else { 'not installed' }
        'Logs'           = $LogDir
    } | Format-List | Out-String | Write-Host
}

switch ($Action) {
    'ensure' {
        Write-Log "ensure: $Target"
        $okApi = Start-Studio
        $okServe = Confirm-TailscaleServe
        $okCf = Confirm-Cloudflared
        if (-not ($okApi -and $okServe -and $okCf)) { exit 1 }
    }
    'status' { Show-Status }
    'stop' {
        Stop-Cloudflared | Out-Null
        Stop-Studio | Out-Null
    }
    'restart' {
        Stop-Cloudflared | Out-Null
        Stop-Studio | Out-Null
        $okApi = Start-Studio
        $okServe = Confirm-TailscaleServe
        $okCf = Confirm-Cloudflared
        if (-not ($okApi -and $okServe -and $okCf)) { exit 1 }
    }
    'install' {
        if (-not (Install-Task)) { exit 1 }
        if (-not $RegisterOnly) {
            $okApi = Start-Studio
            $okServe = Confirm-TailscaleServe
            $okCf = Confirm-Cloudflared
            if (-not ($okApi -and $okServe -and $okCf)) { exit 1 }
        }
    }
    'uninstall' {
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction SilentlyContinue
        Write-Log "Scheduled task '$TaskName' removed"
        Stop-Cloudflared | Out-Null
        Stop-Studio | Out-Null
        if ($TsPort -gt 0) {
            $ts = Get-TailnetInfo
            if ($ts -and (Get-ServeProxy $ts) -eq $Target) {
                & $ts.Exe serve "--https=$TsPort" off 2>&1 | Out-Null
                Write-Log "Tailnet mapping :$TsPort removed"
            }
        }
    }
}
