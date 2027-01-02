param(
    [switch]$SyncOnly
)

$ErrorActionPreference = "Stop"

$RepoRaw = "https://raw.githubusercontent.com/SLYVERRR/rustify-releases/main"
$ZipUrl = "https://github.com/SLYVERRR/rustify-releases/releases/latest/download/Rustify-windows-x86_64.zip"
$InstallRoot = Join-Path $env:LOCALAPPDATA "Rustify"
$AppDir = Join-Path $InstallRoot "app"
$ExePath = Join-Path $AppDir "Rustify.exe"
$SyncScript = Join-Path $InstallRoot "rustify-lan-sync.py"
$StartupDir = [Environment]::GetFolderPath("Startup")
$StartMenuDir = Join-Path ([Environment]::GetFolderPath("Programs")) "Rustify"

New-Item -ItemType Directory -Force -Path $InstallRoot | Out-Null

if (-not $SyncOnly) {
    Write-Host "Downloading Rustify for Windows..."
    $TempZip = Join-Path $env:TEMP "Rustify-windows-x86_64.zip"
    Invoke-WebRequest -Uri $ZipUrl -OutFile $TempZip -UseBasicParsing

    Get-Process -Name "Rustify" -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
    Start-Sleep -Milliseconds 500

    New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
    Expand-Archive -Path $TempZip -DestinationPath $AppDir -Force
    Remove-Item -Path $TempZip -Force -ErrorAction SilentlyContinue

    New-Item -ItemType Directory -Force -Path $StartMenuDir | Out-Null
    $Shell = New-Object -ComObject WScript.Shell
    $AppLink = $Shell.CreateShortcut((Join-Path $StartMenuDir "Rustify.lnk"))
    $AppLink.TargetPath = $ExePath
    $AppLink.WorkingDirectory = $AppDir
    $AppLink.Save()

    Write-Host "Installed Rustify to $ExePath"
}

Write-Host "Downloading 2-way Wi-Fi downloads sync helper..."
Invoke-WebRequest -Uri "$RepoRaw/rustify-lan-sync.py" -OutFile $SyncScript -UseBasicParsing

$Py = $null
foreach ($Candidate in @("pythonw", "pyw", "python", "py")) {
    $Cmd = Get-Command $Candidate -ErrorAction SilentlyContinue
    if ($Cmd) {
        $Py = $Cmd.Source
        break
    }
}

if (-not $Py) {
    Write-Host ""
    Write-Host "Python 3 was not found, so Wi-Fi downloads sync auto-start was skipped."
    Write-Host "Install Python 3 with: winget install Python.Python.3.12"
    Write-Host "Then re-run this script with -SyncOnly to enable 2-way Wi-Fi sync."
    exit 0
}

# Stop any previous sync instance before starting the updated script
Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%rustify-lan-sync.py%'" -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$Shell = New-Object -ComObject WScript.Shell
$SyncLink = $Shell.CreateShortcut((Join-Path $StartupDir "RustifyLanSync.lnk"))
$SyncLink.TargetPath = $Py
$SyncLink.Arguments = "`"$SyncScript`""
$SyncLink.WorkingDirectory = $InstallRoot
$SyncLink.WindowStyle = 7
$SyncLink.Save()

$IsPyLauncher = [System.IO.Path]::GetFileNameWithoutExtension($Py) -in @("py", "pyw")
$ArgsList = if ($IsPyLauncher) { @("-3", "`"$SyncScript`"") } else { @("`"$SyncScript`"") }
if ($IsPyLauncher) {
    $SyncLink.Arguments = "-3 `"$SyncScript`""
    $SyncLink.Save()
}

Start-Process -FilePath $Py -ArgumentList $ArgsList -WindowStyle Hidden
Write-Host "Started 2-way Wi-Fi downloads sync (auto-starts at sign-in)."

# Add Windows Firewall rules when elevated; otherwise print the exact commands
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$Principal = New-Object Security.Principal.WindowsPrincipal($Identity)
$IsAdmin = $Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

if ($IsAdmin) {
    foreach ($Spec in @(
        @{ Name = "Rustify LAN Sync TCP 8765"; Protocol = "TCP"; Port = 8765 },
        @{ Name = "Rustify LAN Sync UDP 8766"; Protocol = "UDP"; Port = 8766 }
    )) {
        Remove-NetFirewallRule -DisplayName $Spec.Name -ErrorAction SilentlyContinue | Out-Null
        New-NetFirewallRule -DisplayName $Spec.Name -Direction Inbound -Action Allow `
            -Protocol $Spec.Protocol -LocalPort $Spec.Port -Profile Private | Out-Null
    }
    Write-Host "Opened Private-network firewall ports 8765/tcp and 8766/udp."
} else {
    Write-Host ""
    Write-Host "Run these two lines in an Administrator PowerShell to allow phone sync through Windows Firewall:"
    Write-Host 'New-NetFirewallRule -DisplayName "Rustify LAN Sync TCP 8765" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8765 -Profile Private'
    Write-Host 'New-NetFirewallRule -DisplayName "Rustify LAN Sync UDP 8766" -Direction Inbound -Action Allow -Protocol UDP -LocalPort 8766 -Profile Private'
}
