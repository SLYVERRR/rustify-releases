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
    $Cmds = Get-Command $Candidate -All -ErrorAction SilentlyContinue
    foreach ($Cmd in $Cmds) {
        if (-not $Cmd.Source -or $Cmd.Source -like "*\WindowsApps\*") {
            continue
        }
        $Base = [System.IO.Path]::GetFileNameWithoutExtension($Cmd.Source)
        $VerArgs = if ($Base -in @("py", "pyw")) { @("-3", "--version") } else { @("--version") }
        try {
            $VerOut = & $Cmd.Source @VerArgs 2>&1
            if ($LASTEXITCODE -eq 0 -and "$VerOut" -match "Python 3") {
                $Py = $Cmd.Source
                break
            }
        } catch {
            continue
        }
    }
    if ($Py) { break }
}

if (-not $Py) {
    Write-Host ""
    Write-Host "Real Python 3 was not found (Microsoft Store stubs are skipped), so Wi-Fi downloads sync was skipped."
    Write-Host "Install Python 3 with: winget install Python.Python.3.12"
    Write-Host "Then re-run this script with -SyncOnly to enable 2-way Wi-Fi sync."
    exit 0
}

# Stop any previous sync instance before starting the updated script
Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%rustify-lan-sync.py%'" -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Milliseconds 300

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
Write-Host "Started 2-way Wi-Fi downloads sync using: $Py (auto-starts at sign-in)."

# Verify local server came up cleanly
$Healthy = $false
$HealthIps = @()
for ($i = 0; $i -lt 8; $i++) {
    Start-Sleep -Milliseconds 350
    try {
        $Resp = Invoke-RestMethod -Uri "http://127.0.0.1:8765/health" -TimeoutSec 2
        if ($Resp.ok) {
            $Healthy = $true
            if ($Resp.ips) { $HealthIps = @($Resp.ips) }
            break
        }
    } catch {
        continue
    }
}

$LogPath = Join-Path $InstallRoot "lan-sync.log"
if ($Healthy) {
    Write-Host "Local sync health check OK (http://127.0.0.1:8765/health)."
    if ($HealthIps.Count -eq 0) {
        $HealthIps = @(Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
            Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" } |
            Select-Object -ExpandProperty IPAddress)
    }
    if ($HealthIps.Count -gt 0) {
        Write-Host "Enter this URL in Rustify Android if auto-detect is blocked by your router:"
        foreach ($Ip in $HealthIps) {
            Write-Host "  http://${Ip}:8765"
        }
    }
} else {
    Write-Host "WARNING: Sync server did not answer on http://127.0.0.1:8765/health."
    if (Test-Path $LogPath) {
        Write-Host "Last lines of ${LogPath}:"
        Get-Content $LogPath -Tail 15
    } else {
        Write-Host "No log created at $LogPath. Try running: $Py `"$SyncScript`""
    }
}

# Add Windows Firewall rules for LocalSubnet on BOTH Private and Public Wi-Fi profiles
$Identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$Principal = New-Object Security.Principal.WindowsPrincipal($Identity)
$IsAdmin = $Principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)

function Test-RustifyFirewallRules {
    foreach ($Name in @("Rustify LAN Sync TCP 8765", "Rustify LAN Sync UDP 8766")) {
        $Rule = Get-NetFirewallRule -DisplayName $Name -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $Rule -or "$($Rule.Enabled)" -ne "True") {
            return $false
        }
    }
    return $true
}

if ($IsAdmin) {
    foreach ($Spec in @(
        @{ Name = "Rustify LAN Sync TCP 8765"; Protocol = "TCP"; Port = 8765 },
        @{ Name = "Rustify LAN Sync UDP 8766"; Protocol = "UDP"; Port = 8766 }
    )) {
        Remove-NetFirewallRule -DisplayName $Spec.Name -ErrorAction SilentlyContinue | Out-Null
        New-NetFirewallRule -DisplayName $Spec.Name -Direction Inbound -Action Allow `
            -Protocol $Spec.Protocol -LocalPort $Spec.Port -Profile Any -RemoteAddress LocalSubnet | Out-Null
    }
} else {
    Write-Host "Requesting administrator permission (UAC) to open Windows Firewall ports 8765/tcp and 8766/udp for Wi-Fi sync..."
    $FwCmd = @(
        "Remove-NetFirewallRule -DisplayName 'Rustify LAN Sync TCP 8765' -ErrorAction SilentlyContinue | Out-Null",
        "New-NetFirewallRule -DisplayName 'Rustify LAN Sync TCP 8765' -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8765 -Profile Any -RemoteAddress LocalSubnet | Out-Null",
        "Remove-NetFirewallRule -DisplayName 'Rustify LAN Sync UDP 8766' -ErrorAction SilentlyContinue | Out-Null",
        "New-NetFirewallRule -DisplayName 'Rustify LAN Sync UDP 8766' -Direction Inbound -Action Allow -Protocol UDP -LocalPort 8766 -Profile Any -RemoteAddress LocalSubnet | Out-Null"
    ) -join "; "
    try {
        Start-Process -FilePath "powershell.exe" -Verb RunAs -Wait -WindowStyle Hidden `
            -ArgumentList @("-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", $FwCmd)
    } catch {
        Write-Host "UAC prompt was declined or canceled."
    }
}

if (Test-RustifyFirewallRules) {
    Write-Host "Opened LocalSubnet firewall ports 8765/tcp and 8766/udp (Private + Public Wi-Fi)."
} else {
    Write-Host ""
    Write-Host "WARNING: Windows Firewall rules could not be verified."
    Write-Host "Run these two lines in an Administrator PowerShell (or click Initialize sync inside Rustify Settings):"
    Write-Host 'New-NetFirewallRule -DisplayName "Rustify LAN Sync TCP 8765" -Direction Inbound -Action Allow -Protocol TCP -LocalPort 8765 -Profile Any -RemoteAddress LocalSubnet'
    Write-Host 'New-NetFirewallRule -DisplayName "Rustify LAN Sync UDP 8766" -Direction Inbound -Action Allow -Protocol UDP -LocalPort 8766 -Profile Any -RemoteAddress LocalSubnet'
}
