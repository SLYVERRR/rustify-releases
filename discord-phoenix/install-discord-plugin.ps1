param(
    [string]$PluginDir = ""
)

$ErrorActionPreference = "Stop"

$RepoRaw = "https://raw.githubusercontent.com/SLYVERRR/rustify-releases/main/discord-phoenix"
$BridgeRoot = Join-Path $env:LOCALAPPDATA "Rustify"
$BridgeScript = Join-Path $BridgeRoot "rustify-mpris-bridge.py"
$StartupDir = [Environment]::GetFolderPath("Startup")
$ScriptDir = if ($PSScriptRoot) { $PSScriptRoot } else { "" }

function Get-AssetFile([string]$Name, [string]$Dest) {
    $Local = if ($ScriptDir) { Join-Path $ScriptDir $Name } else { "" }
    if ($Local -and (Test-Path $Local)) {
        Copy-Item -Path $Local -Destination $Dest -Force
    } else {
        Invoke-WebRequest -Uri "$RepoRaw/$Name" -OutFile $Dest -UseBasicParsing
    }
}

New-Item -ItemType Directory -Force -Path $BridgeRoot | Out-Null

# Detect Discord Phoenix / Sunbird plugin directories
$TargetDirs = @()
if ($PluginDir) {
    $TargetDirs += $PluginDir
} else {
    foreach ($Candidate in @(
        (Join-Path $env:APPDATA "discord-phoenix\sunbird\plugins"),
        (Join-Path $env:LOCALAPPDATA "discord-phoenix\sunbird\plugins"),
        (Join-Path $env:APPDATA "sunbird\plugins"),
        (Join-Path $env:LOCALAPPDATA "sunbird\plugins")
    )) {
        if (Test-Path $Candidate) {
            $TargetDirs += $Candidate
        }
    }
    if ($TargetDirs.Count -eq 0) {
        $TargetDirs += (Join-Path $env:APPDATA "discord-phoenix\sunbird\plugins")
    }
}

Write-Host "[1/3] Installing Rustify SMTC & lyrics bridge..."
Get-AssetFile "rustify-mpris-bridge.py" $BridgeScript

Write-Host "[2/3] Installing Discord Phoenix Spotify Controls plugin..."
foreach ($Dir in $TargetDirs) {
    New-Item -ItemType Directory -Force -Path $Dir | Out-Null
    $DestJs = Join-Path $Dir "spotify-controls.js"
    Get-AssetFile "spotify-controls.js" $DestJs
    Write-Host "Installed plugin to $DestJs"
}

Write-Host "[3/3] Starting background bridge..."
$Py = $null
foreach ($Candidate in @("pythonw", "pyw", "python", "py")) {
    $Cmd = Get-Command $Candidate -ErrorAction SilentlyContinue
    if ($Cmd) {
        $Py = $Cmd.Source
        break
    }
}

if (-not $Py) {
    Write-Host "Python 3 was not found, so the background bridge was skipped."
    Write-Host "Install Python 3 with: winget install Python.Python.3.12"
    Write-Host "Then re-run this script to start the Rustify Discord bridge."
    exit 0
}

Get-CimInstance Win32_Process -Filter "CommandLine LIKE '%rustify-mpris-bridge.py%'" -ErrorAction SilentlyContinue |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

$IsPyLauncher = [System.IO.Path]::GetFileNameWithoutExtension($Py) -in @("py", "pyw")
$ShortcutArgs = if ($IsPyLauncher) { "-3 `"$BridgeScript`"" } else { "`"$BridgeScript`"" }
$StartArgs = if ($IsPyLauncher) { @("-3", "`"$BridgeScript`"") } else { @("`"$BridgeScript`"") }

$Shell = New-Object -ComObject WScript.Shell
$Link = $Shell.CreateShortcut((Join-Path $StartupDir "RustifyDiscordBridge.lnk"))
$Link.TargetPath = $Py
$Link.Arguments = $ShortcutArgs
$Link.WorkingDirectory = $BridgeRoot
$Link.WindowStyle = 7
$Link.Save()

Start-Process -FilePath $Py -ArgumentList $StartArgs -WindowStyle Hidden
Write-Host "Done. Restart Discord Phoenix (or reload plugins) to activate Spotify Controls."
