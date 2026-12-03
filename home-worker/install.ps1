<#
.SYNOPSIS
  Installs or updates the Office Tools YouTube home worker on this Windows PC.

.DESCRIPTION
  Run from an elevated Windows PowerShell 5.1 (or later) inside a copy of the repository:

    powershell -NoProfile -ExecutionPolicy Bypass -File home-worker\install.ps1

  What it does:
    1. winget installs Node.js LTS, yt-dlp, FFmpeg and Deno (machine scope where supported).
    2. Copies every tool (node, yt-dlp, ffmpeg + ffprobe, deno) into <AppRoot>\bin. The worker
       and the update task only ever run these copies: a tool found in a user profile or in a
       folder ordinary users can write would otherwise be a way to run code as SYSTEM.
    3. Copies the worker to <AppRoot>\app\home-worker and yt-server\ytdlp-core.js +
       url-guard.js to <AppRoot>\app\yt-server (the repository layout, so the requires work).
    4. Asks for the VPS URL and the worker key (typed hidden; or -KeyFile) and writes
       <InstallRoot>\worker.json readable only by SYSTEM, Administrators and the worker account.
    5. Runs `node worker.js --self-test` AS THE WORKER ACCOUNT (a one-shot scheduled task), so a
       tool LOCAL SERVICE cannot execute, or a folder it cannot write, shows up now.
    6. Registers the task OfficeToolsWorker (at startup + every 5 minutes, ignored while it is
       already running, no logon needed) and OfficeToolsWorker-Update (daily 04:30 as SYSTEM:
       `yt-dlp -U` and `deno upgrade` on the copies in <AppRoot>\bin, and nothing else).

  Folders and their owners. <AppRoot> (default %ProgramFiles%\OfficeToolsWorker: app, bin and
  the update log) is written only by SYSTEM and Administrators. <InstallRoot> (default
  %ProgramData%\OfficeToolsWorker: worker.json and data\) is in a place where any user may
  create folders, so whoever made it first would own it and could change its permissions at
  any time. Both roots are therefore taken over on every run: owner Administrators for the
  whole tree, then inherited permissions reset and the grants below set again.

  Re-running it is the update: the app files and tools are replaced and the tasks
  re-registered; the config is kept (tool paths refreshed) unless -Reconfigure is given.

.PARAMETER Reconfigure
  Ask for the VPS URL and key again even when a config exists.
.PARAMETER VpsUrl
  The worker API base, e.g. https://tools.example.com/yt-api/ (asked for when omitted).
.PARAMETER KeyFile
  Read the worker key from this file instead of typing it. Delete the file afterwards.
.PARAMETER AtLogon
  Run the worker as the current user at logon instead of LOCAL SERVICE at startup. Only for a
  PC where the tools cannot be made readable for LOCAL SERVICE; the worker then runs only
  while this user is logged on.
.PARAMETER SkipWinget
  Do not install anything with winget; use tools already installed.
.PARAMETER UpdateTools
  Used by the daily update task: update yt-dlp and Deno in place, nothing else.
.PARAMETER InstallRoot
  Config and data. Default C:\ProgramData\OfficeToolsWorker.
.PARAMETER AppRoot
  Worker code and tools. Default C:\Program Files\OfficeToolsWorker.
#>
[CmdletBinding()]
param(
    [switch]$Reconfigure,
    [string]$VpsUrl,
    [string]$KeyFile,
    [switch]$AtLogon,
    [switch]$SkipWinget,
    [switch]$UpdateTools,
    [string]$InstallRoot = (Join-Path $env:ProgramData 'OfficeToolsWorker'),
    [string]$AppRoot = (Join-Path $env:ProgramFiles 'OfficeToolsWorker')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$TaskName       = 'OfficeToolsWorker'
$UpdateTaskName = 'OfficeToolsWorker-Update'
$SelfTestTask   = 'OfficeToolsWorker-SelfTest'
$SidSystem      = 'S-1-5-18'
$SidAdmins      = 'S-1-5-32-544'
$SidLocalSvc    = 'S-1-5-19'
$SidTrustedInst = 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
# The tools the update task may run, and only from <AppRoot>\bin.
$UpdatableTools = @('yt-dlp.exe', 'deno.exe')

# ---------------------------------------------------------------------------------------------
# Pure helpers (no side effects; test\install-ps1.test.js loads these from the parsed file)
# ---------------------------------------------------------------------------------------------

function Test-WorkerKey([string]$Key) {
    return [bool]($Key -cmatch '^otw_[A-Za-z0-9_-]{43}$')
}

# The worker API base as "https://host[:port]/path/", or $null when it is not acceptable:
# https only, no user name/password, no query or fragment. The worker sends its key to this
# URL, so plain http is refused here (the worker itself accepts http only for a loopback host).
function ConvertTo-VpsUrl([string]$Url) {
    if ([string]::IsNullOrWhiteSpace($Url)) { return $null }
    $u = $null
    if (-not [System.Uri]::TryCreate($Url.Trim(), [System.UriKind]::Absolute, [ref]$u)) { return $null }
    if ($u.Scheme -ne 'https') { return $null }
    if ($u.UserInfo -or $u.Query -or $u.Fragment) { return $null }
    $path = $u.AbsolutePath
    if (-not $path.EndsWith('/')) { $path = $path + '/' }
    $port = ''
    if (-not $u.IsDefaultPort) { $port = ':' + $u.Port }
    return 'https://' + $u.Host + $port + $path
}

# True when $Path lies inside a user profile folder (C:\Users\<name>\...), which LOCAL SERVICE
# cannot read.
function Test-InUserProfile([string]$Path, [string]$UsersRoot) {
    if ([string]::IsNullOrWhiteSpace($Path)) { return $false }
    $root = $UsersRoot.TrimEnd('\') + '\'
    return $Path.StartsWith($root, [System.StringComparison]::OrdinalIgnoreCase)
}

# True for an owner that only administrators control: SYSTEM, Administrators, TrustedInstaller.
function Test-TrustedOwnerSid([string]$Sid) {
    return @('S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464') -contains $Sid
}

# True when $Path is exactly <Bin>\<one of $Allowed>: the only files the SYSTEM update task
# runs. No relative parts, no other folder, no other file name.
function Test-ToolPathAllowed([string]$Path, [string]$Bin, [string[]]$Allowed) {
    if ([string]::IsNullOrWhiteSpace($Path) -or [string]::IsNullOrWhiteSpace($Bin)) { return $false }
    if (-not [System.IO.Path]::IsPathRooted($Path)) { return $false }
    if ($Path -match '(^|\\|/)\.\.?(\\|/|$)') { return $false }
    $leaf = Split-Path $Path -Leaf
    if (-not ($Allowed -contains $leaf)) { return $false }
    $want = $Bin.TrimEnd('\') + '\' + $leaf
    return [string]::Equals($Path, $want, [System.StringComparison]::OrdinalIgnoreCase)
}

# The config file text: JSON, keys in a fixed order, empty tools left out.
function New-WorkerConfigJson([hashtable]$Values) {
    $o = [ordered]@{}
    foreach ($k in @('vpsUrl', 'workerKey', 'ytdlp', 'ffmpeg', 'deno', 'workDir', 'logDir')) {
        if ($Values.ContainsKey($k) -and -not [string]::IsNullOrEmpty([string]$Values[$k])) { $o[$k] = [string]$Values[$k] }
    }
    return (New-Object PSObject -Property $o | ConvertTo-Json -Depth 3)
}

# ---------------------------------------------------------------------------------------------
# Steps
# ---------------------------------------------------------------------------------------------

function Write-Step([string]$Text) { Write-Host ''; Write-Host "== $Text" -ForegroundColor Cyan }
function Write-Ok([string]$Text)   { Write-Host "   ok  $Text" -ForegroundColor Green }
function Write-Bad([string]$Text)  { Write-Host "   !!  $Text" -ForegroundColor Yellow }

function Assert-Admin {
    $id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
    $p = New-Object System.Security.Principal.WindowsPrincipal($id)
    if (-not $p.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Run this from an elevated PowerShell (Run as administrator).'
    }
}

function Get-AccountName([string]$Sid) {
    return (New-Object System.Security.Principal.SecurityIdentifier($Sid)).Translate([System.Security.Principal.NTAccount]).Value
}

function Get-WorkerSid {
    if ($AtLogon) { return [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value }
    return $SidLocalSvc
}

function Update-SessionPath {
    $m = [Environment]::GetEnvironmentVariable('Path', 'Machine')
    $u = [Environment]::GetEnvironmentVariable('Path', 'User')
    $env:Path = "$m;$u"
}

function Get-WingetPath {
    $c = Get-Command winget.exe -ErrorAction SilentlyContinue
    if ($c) { return $c.Source }
    $apps = Join-Path $env:ProgramFiles 'WindowsApps'
    $hit = Get-ChildItem -Path $apps -Filter 'Microsoft.DesktopAppInstaller_*_x64__8wekyb3d8bbwe' -Directory -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending | Select-Object -First 1
    if ($hit -and (Test-Path (Join-Path $hit.FullName 'winget.exe'))) { return (Join-Path $hit.FullName 'winget.exe') }
    return $null
}

function Install-WingetPackage([string]$Winget, [string]$Id) {
    $common = @('install', '--exact', '--id', $Id, '--silent', '--accept-package-agreements', '--accept-source-agreements')
    & $Winget @common '--scope' 'machine' | Out-Host
    if ($LASTEXITCODE -eq 0) { Write-Ok "$Id (machine scope)"; return }
    # Already installed (any scope) or no machine-scope installer: try without a scope.
    & $Winget @common | Out-Host
    if ($LASTEXITCODE -eq 0) { Write-Ok $Id; return }
    Write-Bad "$Id : winget exit code $LASTEXITCODE (already installed is fine; the path check below decides)"
}

# The real file behind a winget "Links" entry (a symbolic link), or the path itself.
function Resolve-LinkTarget([string]$Path) {
    $item = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
    if ($null -eq $item) { return $null }
    if ($item.PSObject.Properties['Target'] -and $item.Target) {
        $t = @($item.Target)[0]
        if (-not [System.IO.Path]::IsPathRooted($t)) { $t = Join-Path (Split-Path $Path) $t }
        if (Test-Path -LiteralPath $t) { return (Resolve-Path -LiteralPath $t).Path }
    }
    return $item.FullName
}

function Find-Tool([string]$Exe, [string]$PackageId) {
    $candidates = New-Object System.Collections.Generic.List[string]
    $candidates.Add((Join-Path $env:ProgramFiles "WinGet\Links\$Exe"))
    foreach ($root in @((Join-Path $env:ProgramFiles 'WinGet\Packages'), (Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Packages'))) {
        $dirs = Get-ChildItem -Path $root -Directory -Filter "$PackageId*" -ErrorAction SilentlyContinue
        foreach ($d in @($dirs)) {
            $f = Get-ChildItem -Path $d.FullName -Recurse -Filter $Exe -File -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($f) { $candidates.Add($f.FullName) }
        }
    }
    $cmd = Get-Command $Exe -ErrorAction SilentlyContinue
    if ($cmd) { $candidates.Add($cmd.Source) }
    $candidates.Add((Join-Path $env:LOCALAPPDATA "Microsoft\WinGet\Links\$Exe"))
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) {
            $r = Resolve-LinkTarget $c
            if ($r) { return $r }
        }
    }
    return $null
}

# Copies a tool (and the sibling files named in $Also, e.g. ffprobe.exe next to ffmpeg.exe)
# into the admin-only <AppRoot>\bin and returns the copy's path. The worker and the update task
# run only these copies, whatever folder winget or PATH found the tool in: a user-writable
# original can then not be swapped for something that runs as LOCAL SERVICE or SYSTEM.
function Copy-ToolToBin([string]$Path, [string[]]$Also) {
    if (-not $Path) { return $null }
    $bin = Join-Path $AppRoot 'bin'
    New-Item -ItemType Directory -Force -Path $bin | Out-Null
    $dest = Join-Path $bin (Split-Path $Path -Leaf)
    $same = [string]::Equals((Resolve-Path -LiteralPath $Path).Path, $dest, [System.StringComparison]::OrdinalIgnoreCase)
    if (-not $same) { Copy-Item -LiteralPath $Path -Destination $dest -Force }
    foreach ($a in @($Also)) {
        if (-not $a) { continue }
        $src = Join-Path (Split-Path $Path) $a
        if ((-not $same) -and (Test-Path -LiteralPath $src)) { Copy-Item -LiteralPath $src -Destination (Join-Path $bin $a) -Force }
    }
    $usersRoot = Split-Path $env:PUBLIC
    if (Test-InUserProfile $Path $usersRoot) { Write-Ok "copied $(Split-Path $Path -Leaf) out of the user profile to $bin" }
    return $dest
}

function Invoke-Icacls([string[]]$IcaclsArgs) {
    & icacls.exe @IcaclsArgs | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "icacls failed ($LASTEXITCODE) on $($IcaclsArgs[0])" }
}

# Takes $Root over whatever its history: owner Administrators for the whole tree, then on the
# root SYSTEM + Administrators full and the worker account read & execute with nothing
# inherited, then every child reset to inherit only that. A folder someone else created first
# (any user may create folders in ProgramData) loses its owner's rights here, and so does any
# child they made with its own permissions.
function Reset-RootAcls([string]$Root, [string]$WorkerSid) {
    New-Item -ItemType Directory -Force -Path $Root | Out-Null
    $item = Get-Item -LiteralPath $Root -Force
    if ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) { throw "$Root is a link or junction; remove it and run install.ps1 again." }
    $owner = (Get-Acl -LiteralPath $Root).GetOwner([System.Security.Principal.SecurityIdentifier]).Value
    if (-not (Test-TrustedOwnerSid $owner)) {
        Write-Bad "$Root was owned by $owner, not by an administrator account: taking it over and resetting its permissions"
    }
    Invoke-Icacls @($Root, '/setowner', "*$SidAdmins", '/T', '/C', '/L', '/Q')
    Invoke-Icacls @($Root, '/inheritance:r', '/grant:r', "*${SidSystem}:(OI)(CI)F", "*${SidAdmins}:(OI)(CI)F", "*${WorkerSid}:(OI)(CI)RX")
    if (@(Get-ChildItem -LiteralPath $Root -Force).Count -gt 0) {
        Invoke-Icacls @((Join-Path $Root '*'), '/reset', '/T', '/C', '/L', '/Q')
    }
}

# <InstallRoot>: as Reset-RootAcls; data\ writable by the worker. <AppRoot>: the same grants,
# the worker may only read and run. worker.json is narrowed by Protect-ConfigFile afterwards.
function Set-FolderAcls([string]$WorkerSid) {
    Reset-RootAcls $InstallRoot $WorkerSid
    Reset-RootAcls $AppRoot $WorkerSid
    foreach ($d in @('data', 'data\jobs', 'data\logs')) { New-Item -ItemType Directory -Force -Path (Join-Path $InstallRoot $d) | Out-Null }
    foreach ($d in @('app', 'bin', 'logs')) { New-Item -ItemType Directory -Force -Path (Join-Path $AppRoot $d) | Out-Null }
    Invoke-Icacls @((Join-Path $InstallRoot 'data'), '/grant', "*${WorkerSid}:(OI)(CI)M")
}

# The old layout kept app\ and bin\ under <InstallRoot>; nothing runs from there any more.
function Remove-OldLayout {
    foreach ($old in @('app', 'bin')) {
        $p = Join-Path $InstallRoot $old
        if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force; Write-Ok "removed the old $p" }
    }
}

function Protect-ConfigFile([string]$File, [string]$WorkerSid) {
    Invoke-Icacls @($File, '/inheritance:r', '/grant:r', "*${SidSystem}:F", "*${SidAdmins}:F", "*${WorkerSid}:R")
}

function Copy-App([string]$RepoRoot) {
    $srcWorker = Join-Path $RepoRoot 'home-worker'
    $srcCore = Join-Path $RepoRoot 'yt-server'
    foreach ($f in @((Join-Path $srcWorker 'worker.js'), (Join-Path $srcCore 'ytdlp-core.js'), (Join-Path $srcCore 'url-guard.js'))) {
        if (-not (Test-Path -LiteralPath $f)) { throw "Missing $f - run install.ps1 from inside the Office Tools repository." }
    }
    $app = Join-Path $AppRoot 'app'
    $dstWorker = Join-Path $app 'home-worker'
    $dstCore = Join-Path $app 'yt-server'
    if (Test-Path -LiteralPath $dstWorker) { Remove-Item -LiteralPath $dstWorker -Recurse -Force }
    New-Item -ItemType Directory -Force -Path (Join-Path $dstWorker 'lib'), $dstCore | Out-Null
    Copy-Item -Path (Join-Path $srcWorker '*.js'), (Join-Path $srcWorker '*.json'), (Join-Path $srcWorker '*.ps1') -Destination $dstWorker -Force
    Copy-Item -Path (Join-Path $srcWorker 'lib\*.js') -Destination (Join-Path $dstWorker 'lib') -Force
    Copy-Item -LiteralPath (Join-Path $srcCore 'ytdlp-core.js'), (Join-Path $srcCore 'url-guard.js') -Destination $dstCore -Force
    Write-Ok "worker copied to $app"
}

function Read-WorkerKey {
    if ($KeyFile) {
        $k = (Get-Content -LiteralPath $KeyFile -Raw -Encoding UTF8).Trim()
        Write-Host "   Key read from $KeyFile - delete that file now."
        return $k
    }
    $sec = Read-Host -AsSecureString 'Worker key (web admin -> YouTube -> Rotate key; typing is hidden)'
    $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($sec)
    try { return ([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)).Trim() }
    finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

function Write-ConfigFile([string]$File, [string]$Json) {
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($File, $Json, $utf8NoBom)
}

function New-WorkerPrincipal {
    if ($AtLogon) {
        return New-ScheduledTaskPrincipal -UserId ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name) -LogonType Interactive -RunLevel Limited
    }
    return New-ScheduledTaskPrincipal -UserId (Get-AccountName $SidLocalSvc) -LogonType ServiceAccount -RunLevel Limited
}

function New-WorkerAction([string]$Node, [string]$Arguments) {
    $dir = Join-Path $AppRoot 'app\home-worker'
    return New-ScheduledTaskAction -Execute $Node -Argument $Arguments -WorkingDirectory $dir
}

# Runs the self-test as the worker account and returns the parsed report (or $null).
function Invoke-SelfTest([string]$Node, [string]$ConfigFile) {
    $report = Join-Path $InstallRoot 'data\selftest.json'
    if (Test-Path -LiteralPath $report) { Remove-Item -LiteralPath $report -Force }
    $workerJs = Join-Path $AppRoot 'app\home-worker\worker.js'
    $arguments = "`"$workerJs`" --config `"$ConfigFile`" --self-test --report `"$report`""
    if ($AtLogon) {
        & $Node $workerJs --config $ConfigFile --self-test --report $report | Out-Host
    } else {
        Unregister-ScheduledTask -TaskName $SelfTestTask -Confirm:$false -ErrorAction SilentlyContinue
        $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 5) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
        Register-ScheduledTask -TaskName $SelfTestTask -Action (New-WorkerAction $Node $arguments) -Principal (New-WorkerPrincipal) -Settings $settings -Force | Out-Null
        try {
            Start-ScheduledTask -TaskName $SelfTestTask
            $deadline = (Get-Date).AddSeconds(120)
            Start-Sleep -Seconds 2
            while ((Get-Date) -lt $deadline -and (Get-ScheduledTask -TaskName $SelfTestTask).State -eq 'Running') { Start-Sleep -Seconds 1 }
        } finally {
            Unregister-ScheduledTask -TaskName $SelfTestTask -Confirm:$false -ErrorAction SilentlyContinue
        }
    }
    if (-not (Test-Path -LiteralPath $report)) { return $null }
    return (Get-Content -LiteralPath $report -Raw -Encoding UTF8 | ConvertFrom-Json)
}

function Register-WorkerTasks([string]$Node, [string]$ConfigFile) {
    $workerJs = Join-Path $AppRoot 'app\home-worker\worker.js'
    $action = New-WorkerAction $Node "`"$workerJs`" --config `"$ConfigFile`""
    if ($AtLogon) {
        $triggers = @(New-ScheduledTaskTrigger -AtLogOn -User ([System.Security.Principal.WindowsIdentity]::GetCurrent().Name))
    } else {
        $boot = New-ScheduledTaskTrigger -AtStartup
        $boot.Delay = 'PT1M'
        $triggers = @($boot)
    }
    # Every 5 minutes as well: Task Scheduler restarts a task that failed to START, not one
    # that exited, so this repetition (ignored while the worker runs) brings a crashed worker back.
    $triggers += New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(1) -RepetitionInterval (New-TimeSpan -Minutes 5)
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
        -MultipleInstances IgnoreNew -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -DontStopOnIdleEnd
    Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $triggers -Principal (New-WorkerPrincipal) -Settings $settings `
        -Description 'Office Tools YouTube home worker (pulls download jobs from the VPS).' -Force | Out-Null
    Write-Ok "task $TaskName"

    $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    $script = Join-Path $AppRoot 'app\home-worker\install.ps1'
    $uAction = New-ScheduledTaskAction -Execute $ps -Argument "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$script`" -UpdateTools -InstallRoot `"$InstallRoot`" -AppRoot `"$AppRoot`""
    $uTrigger = New-ScheduledTaskTrigger -Daily -At '04:30'
    $uPrincipal = New-ScheduledTaskPrincipal -UserId (Get-AccountName $SidSystem) -LogonType ServiceAccount -RunLevel Highest
    $uSettings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes 30) -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries
    Register-ScheduledTask -TaskName $UpdateTaskName -Action $uAction -Trigger $uTrigger -Principal $uPrincipal -Settings $uSettings `
        -Description 'Updates yt-dlp and Deno for the Office Tools home worker.' -Force | Out-Null
    Write-Ok "task $UpdateTaskName (daily 04:30)"
}

# One tool's self-updater, run as SYSTEM, only when the path is <AppRoot>\bin\<tool> and is a
# plain file (not a link). Windows PowerShell 5.1 turns every stderr line of a native program
# into an error record when it is redirected, and with ErrorActionPreference Stop the first one
# (deno prints its progress there, yt-dlp its warnings) would end the update half-way: the call
# runs under Continue, and its exit code is logged.
function Invoke-ToolUpdate($Lines, [string]$Path, [string[]]$ToolArgs) {
    $bin = Join-Path $AppRoot 'bin'
    if (-not (Test-ToolPathAllowed $Path $bin $UpdatableTools)) {
        $Lines.Add("refused to run $Path : the update task runs only $bin\<tool> (re-run install.ps1)")
        return
    }
    if (-not (Test-Path -LiteralPath $Path -PathType Leaf)) { $Lines.Add("$Path is missing"); return }
    if ((Get-Item -LiteralPath $Path -Force).Attributes -band [System.IO.FileAttributes]::ReparsePoint) {
        $Lines.Add("refused to run $Path : it is a link"); return
    }
    $eap = $ErrorActionPreference
    $ErrorActionPreference = 'Continue'
    try {
        $out = & $Path @ToolArgs 2>&1 | ForEach-Object { "$_" } | Out-String
        $code = $LASTEXITCODE
    } finally { $ErrorActionPreference = $eap }
    $Lines.Add("$(Split-Path $Path -Leaf) $($ToolArgs -join ' ') (exit $code): $($out.Trim())")
}

# Daily, as SYSTEM: the tools' own updaters (winget is often unavailable to SYSTEM). yt-dlp
# verifies what it downloads against its release checksums. The log goes to <AppRoot>\logs,
# which the worker account cannot write (a folder it can write could be turned into a link
# that makes this SYSTEM task write or delete somewhere else).
function Invoke-UpdateTools {
    $cfgFile = Join-Path $InstallRoot 'worker.json'
    $logDir = Join-Path $AppRoot 'logs'
    New-Item -ItemType Directory -Force -Path $logDir | Out-Null
    $log = Join-Path $logDir ('update-' + (Get-Date -Format 'yyyyMMdd') + '.log')
    $cfg = Get-Content -LiteralPath $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json
    $lines = New-Object System.Collections.Generic.List[string]
    $lines.Add((Get-Date -Format 's') + ' update start')
    if ($cfg.PSObject.Properties['ytdlp'] -and $cfg.ytdlp) { Invoke-ToolUpdate $lines ([string]$cfg.ytdlp) @('-U') }
    if ($cfg.PSObject.Properties['deno'] -and $cfg.deno) { Invoke-ToolUpdate $lines ([string]$cfg.deno) @('upgrade') }
    $lines.Add((Get-Date -Format 's') + ' update end')
    Add-Content -LiteralPath $log -Value $lines -Encoding UTF8
    Get-ChildItem -LiteralPath $logDir -Filter 'update-*.log' | Where-Object { $_.LastWriteTime -lt (Get-Date).AddDays(-30) } | Remove-Item -Force
}

function Show-Status {
    $logs = Join-Path $InstallRoot 'data\logs'
    Write-Host ''
    Write-Host 'Check the worker:'
    Write-Host "  Get-ScheduledTask $TaskName | Get-ScheduledTaskInfo"
    Write-Host "  Get-Content (Get-ChildItem '$logs\worker-*.log' | Sort-Object Name | Select-Object -Last 1).FullName -Tail 50"
    Write-Host "  Start-ScheduledTask $TaskName   /   Stop-ScheduledTask $TaskName"
    Write-Host '  Web admin -> YouTube shows the worker online with its tool versions.'
}

function Install-Worker {
    Assert-Admin
    $repoRoot = Split-Path $PSScriptRoot -Parent
    $workerSid = Get-WorkerSid
    $cfgFile = Join-Path $InstallRoot 'worker.json'

    Write-Step 'Folders'
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing) { Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue }
    Set-FolderAcls $workerSid
    Write-Ok "$AppRoot (app, tools) and $InstallRoot (config, data): owner Administrators, permissions reset"

    Write-Step 'Tools'
    if (-not $SkipWinget) {
        $winget = Get-WingetPath
        if (-not $winget) { throw 'winget was not found. Install "App Installer" from the Microsoft Store, or re-run with -SkipWinget.' }
        foreach ($id in @('OpenJS.NodeJS.LTS', 'yt-dlp.yt-dlp', 'Gyan.FFmpeg', 'DenoLand.Deno')) { Install-WingetPackage $winget $id }
    }
    Update-SessionPath
    $node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if (-not (Test-Path -LiteralPath $node)) { $node = Find-Tool 'node.exe' 'OpenJS.NodeJS' }
    if (-not $node) { throw 'node.exe was not found.' }
    $nodeMajor = [int](((& $node --version) -replace '^v', '').Split('.')[0])
    if ($nodeMajor -lt 22) { throw "Node.js $nodeMajor is too old; the worker needs 22 or later." }
    $node = Copy-ToolToBin $node @()
    $ytdlp = Copy-ToolToBin (Find-Tool 'yt-dlp.exe' 'yt-dlp.yt-dlp') @()
    $ffmpeg = Copy-ToolToBin (Find-Tool 'ffmpeg.exe' 'Gyan.FFmpeg') @('ffprobe.exe')
    $deno = Copy-ToolToBin (Find-Tool 'deno.exe' 'DenoLand.Deno') @()
    if (-not $ytdlp) { throw 'yt-dlp.exe was not found after the install.' }
    Write-Ok "node   $node"
    Write-Ok "yt-dlp $ytdlp"
    if ($ffmpeg) { Write-Ok "ffmpeg $ffmpeg" } else { Write-Bad 'ffmpeg not found: video merges and mp3 will fail' }
    if ($deno) { Write-Ok "deno   $deno" } else { Write-Bad 'deno not found: yt-dlp will use Node for YouTube challenges' }

    Write-Step 'Files'
    Copy-App $repoRoot
    Remove-OldLayout

    Write-Step 'Config'
    $values = @{ ffmpeg = $ffmpeg; deno = $deno; ytdlp = $ytdlp
                 workDir = (Join-Path $InstallRoot 'data\jobs'); logDir = (Join-Path $InstallRoot 'data\logs') }
    $old = $null
    if ((Test-Path -LiteralPath $cfgFile) -and -not $Reconfigure) {
        try { $old = Get-Content -LiteralPath $cfgFile -Raw -Encoding UTF8 | ConvertFrom-Json } catch { $old = $null }
    }
    if ($old -and $old.PSObject.Properties['vpsUrl'] -and $old.PSObject.Properties['workerKey'] -and (Test-WorkerKey $old.workerKey)) {
        $values.vpsUrl = $old.vpsUrl
        $values.workerKey = $old.workerKey
        Write-Ok "kept the existing VPS URL and key (-Reconfigure to change them)"
    } else {
        $url = ConvertTo-VpsUrl $VpsUrl
        while (-not $url) {
            $url = ConvertTo-VpsUrl (Read-Host 'VPS worker API base (e.g. https://tools.example.com/yt-api/)')
            if (-not $url) { Write-Bad 'Needs an https:// URL without user name, query or fragment.' }
        }
        $key = Read-WorkerKey
        while (-not (Test-WorkerKey $key)) {
            if ($KeyFile) { throw 'The key file does not hold a worker key (otw_ followed by 43 characters).' }
            Write-Bad 'That is not a worker key (otw_ followed by 43 characters).'
            $key = Read-WorkerKey
        }
        $values.vpsUrl = $url
        $values.workerKey = $key
    }
    Write-ConfigFile $cfgFile (New-WorkerConfigJson $values)
    $values.workerKey = $null
    Protect-ConfigFile $cfgFile $workerSid
    Write-Ok "$cfgFile (readable by SYSTEM, Administrators and $(Get-AccountName $workerSid) only)"

    Write-Step "Self-test as $(Get-AccountName $workerSid)"
    $report = Invoke-SelfTest $node $cfgFile
    if ($null -eq $report) {
        Write-Bad 'The self-test did not produce a report: the worker account may not be able to run node.exe or write data\.'
    } else {
        foreach ($c in @($report.checks)) { if ($c.ok) { Write-Ok "$($c.name)  $($c.detail)" } else { Write-Bad "$($c.name)  $($c.detail)" } }
    }
    $passed = ($null -ne $report) -and [bool]$report.ok
    if (-not $passed) {
        Write-Bad 'Fix the failing checks and run install.ps1 again. If the worker account cannot run the tools, -AtLogon runs it as you instead.'
    }

    Write-Step 'Tasks'
    Register-WorkerTasks $node $cfgFile
    if ($passed) { Start-ScheduledTask -TaskName $TaskName; Write-Ok 'worker started' }

    Write-Step 'Power'
    $a = Read-Host 'Stop this PC from sleeping on AC power so jobs are not missed? (y/N)'
    if ($a -match '^[yY]') { & powercfg.exe /change standby-timeout-ac 0; Write-Ok 'sleep on AC power disabled' }

    Show-Status
    if (-not $passed) { exit 1 }
}

if ($MyInvocation.InvocationName -ne '.') {
    if ($UpdateTools) { Invoke-UpdateTools } else { Install-Worker }
}
