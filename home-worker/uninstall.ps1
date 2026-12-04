<#
.SYNOPSIS
  Removes the Office Tools YouTube home worker from this PC.

.DESCRIPTION
  Run from an elevated Windows PowerShell:

    powershell -NoProfile -ExecutionPolicy Bypass -File home-worker\uninstall.ps1 [-RemoveConfig]

  Always: stops and unregisters the tasks OfficeToolsWorker, OfficeToolsWorker-Update (and a
  leftover OfficeToolsWorker-SelfTest), deletes <AppRoot> (the app, the copied tools and the
  update log) and the job folder.
  Kept unless -RemoveConfig: worker.json (VPS URL + key) and the worker logs in <InstallRoot>,
  so a later install.ps1 run picks the config up again. -RemoveConfig deletes the whole
  <InstallRoot> folder too.
  Node.js, yt-dlp, FFmpeg and Deno installed by winget are left installed; remove them with
  `winget uninstall --id <id>` if nothing else uses them.

.PARAMETER RemoveConfig
  Also delete worker.json and the logs (the whole install folder).
.PARAMETER InstallRoot
  Config and data. Default C:\ProgramData\OfficeToolsWorker.
.PARAMETER AppRoot
  Worker code and tools. Default C:\Program Files\OfficeToolsWorker.
#>
[CmdletBinding()]
param(
    [switch]$RemoveConfig,
    [string]$InstallRoot = (Join-Path $env:ProgramData 'OfficeToolsWorker'),
    [string]$AppRoot = (Join-Path $env:ProgramFiles 'OfficeToolsWorker')
)

$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 2

$id = [System.Security.Principal.WindowsIdentity]::GetCurrent()
if (-not (New-Object System.Security.Principal.WindowsPrincipal($id)).IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)) {
    throw 'Run this from an elevated PowerShell (Run as administrator).'
}

foreach ($name in @('OfficeToolsWorker', 'OfficeToolsWorker-Update', 'OfficeToolsWorker-SelfTest')) {
    $t = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($t) {
        Stop-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskName $name -Confirm:$false
        Write-Host "removed task $name"
    }
}

if (Test-Path -LiteralPath $AppRoot) {
    Remove-Item -LiteralPath $AppRoot -Recurse -Force
    Write-Host "removed $AppRoot (app, tools, update log)"
}

if (Test-Path -LiteralPath $InstallRoot) {
    if ($RemoveConfig) {
        Remove-Item -LiteralPath $InstallRoot -Recurse -Force
        Write-Host "removed $InstallRoot (config, logs)"
    } else {
        # app and bin are here only from an older install layout.
        foreach ($sub in @('app', 'bin', 'data\jobs', 'data\selftest.json')) {
            $p = Join-Path $InstallRoot $sub
            if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force; Write-Host "removed $p" }
        }
        Write-Host "kept $(Join-Path $InstallRoot 'worker.json') and the logs (-RemoveConfig deletes them)"
    }
}

Write-Host 'Node.js, yt-dlp, FFmpeg and Deno stay installed (winget uninstall --id <id> removes one).'
Write-Host 'Rotate the worker key in the web admin if this PC will not run the worker again.'
