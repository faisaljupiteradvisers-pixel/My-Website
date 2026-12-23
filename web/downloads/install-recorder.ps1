# FollowFK Recorder - one-line setup for Windows PCs that block unknown .exe files
# (Smart App Control / SmartScreen). It uses the official, signed Python from python.org.
#
#   Paste in PowerShell:
#   irm https://followfk.github.io/downloads/install-recorder.ps1 | iex
#
# What it does: 1) installs Python 3.12 for this Windows user if it is missing (winget),
# 2) installs the 4 audio / network libraries the recorder needs, 3) downloads the recorder,
# 4) starts it: log in once, after that it runs in the background and starts with Windows.
$ErrorActionPreference = "Stop"
$Base = "https://followfk.github.io/downloads"
$Dir  = Join-Path $env:LOCALAPPDATA "FollowFK Recorder"
function Say($t) { Write-Host "  $t" -ForegroundColor Cyan }

function Find-Python {
    $cands = @()
    $cands += Get-ChildItem (Join-Path $env:LOCALAPPDATA "Programs\Python") -Filter "Python3*" -Directory -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName "python.exe" }
    $cands += Get-ChildItem "$env:ProgramFiles\Python3*" -Directory -ErrorAction SilentlyContinue |
        Sort-Object Name -Descending | ForEach-Object { Join-Path $_.FullName "python.exe" }
    foreach ($p in $cands) {
        if (Test-Path $p) {
            $v = & $p -c "import sys; print(sys.version_info[0]*100+sys.version_info[1])" 2>$null
            if ([int]$v -ge 310) { return $p }
        }
    }
    return $null
}

Write-Host ""
Write-Host "FollowFK Recorder setup" -ForegroundColor White
$py = Find-Python
if (-not $py) {
    Say "Installing Python 3.12 (official, signed by the Python Software Foundation)..."
    winget install -e --id Python.Python.3.12 --scope user --silent --accept-package-agreements --accept-source-agreements | Out-Null
    $py = Find-Python
    if (-not $py) { throw "Python could not be installed. Install Python 3.12 from python.org, then run this line again." }
}
Say "Python: $py"

& $py -c "import pyaudiowpatch, numpy, soundfile, requests, tkinter" 2>$null
if ($LASTEXITCODE -ne 0) {
    Say "Installing the audio libraries (1-2 minutes)..."
    & $py -m pip install --user --quiet --disable-pip-version-check pyaudiowpatch numpy soundfile requests
    if ($LASTEXITCODE -ne 0) { throw "Library install failed. Check the internet and run this line again." }
}

New-Item -ItemType Directory -Force $Dir | Out-Null
$script = Join-Path $Dir "followfk_recorder.py"
Say "Downloading the recorder..."
Invoke-WebRequest "$Base/followfk_recorder.py" -OutFile $script -UseBasicParsing

$pyw = Join-Path (Split-Path $py) "pythonw.exe"
# Start menu shortcut, to open the recorder window again later
try {
    $lnk = Join-Path ([Environment]::GetFolderPath("Programs")) "FollowFK Recorder.lnk"
    $s = (New-Object -ComObject WScript.Shell).CreateShortcut($lnk)
    $s.TargetPath = $pyw; $s.Arguments = "`"$script`""; $s.WorkingDirectory = $Dir; $s.Save()
} catch { }

# an older copy (exe or script) must not keep running next to this one
Get-CimInstance Win32_Process -Filter "Name='FollowFK-Recorder.exe' or Name='pythonw.exe' or Name='python.exe'" -ErrorAction SilentlyContinue |
    Where-Object { $_.Name -eq "FollowFK-Recorder.exe" -or $_.CommandLine -like "*followfk_recorder.py*" } |
    ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-Sleep -Seconds 1

Say "Starting... log in with your FollowFK email and password in the window that opens."
Start-Process $pyw -ArgumentList "`"$script`""
Write-Host "  Done. After login the recorder works in the background and starts with Windows." -ForegroundColor Green
