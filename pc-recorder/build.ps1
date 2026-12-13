# Builds FollowFK-Recorder.exe (one file, no console) and copies it to web/downloads.
# Needs: python -m pip install -r requirements.txt pyinstaller
# Cloudflare Pages serves files up to 25 MB, so unused libraries are excluded.
Set-Location $PSScriptRoot
python -m PyInstaller --noconfirm --onefile --windowed --name "FollowFK-Recorder" `
  --collect-binaries _soundfile_data --collect-data _soundfile_data `
  --hidden-import pyaudiowpatch `
  --exclude-module setuptools --exclude-module pkg_resources --exclude-module cryptography `
  --exclude-module psutil --exclude-module xml.dom --exclude-module pydoc --exclude-module unittest `
  --exclude-module multiprocessing --exclude-module numpy.f2py --exclude-module numpy.testing `
  --exclude-module distutils --exclude-module lib2to3 --exclude-module email.mime `
  followfk_recorder.py
if ($LASTEXITCODE -ne 0) { throw "PyInstaller failed (exit $LASTEXITCODE)" }
New-Item -ItemType Directory -Force ..\web\downloads | Out-Null
Copy-Item dist\FollowFK-Recorder.exe ..\web\downloads\FollowFK-Recorder.exe -Force
Copy-Item followfk_recorder.py ..\web\downloads\followfk_recorder.py -Force   # for install-recorder.ps1 (PCs that block .exe)
$mb = [math]::Round((Get-Item ..\web\downloads\FollowFK-Recorder.exe).Length / 1MB, 1)
"FollowFK-Recorder.exe: $mb MB" + $(if ($mb -ge 25) { "  (TOO BIG for Cloudflare Pages: 25 MB max)" } else { "" })
