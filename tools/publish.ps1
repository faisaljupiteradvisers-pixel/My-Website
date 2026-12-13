# Publishes the current FollowFK code to GitHub; Cloudflare then redeploys the website by itself.
#   powershell -File tools\publish.ps1 "what changed"
# Only the committed followfk folder is sent, as a clean snapshot (no old history, nothing else from the PC).
param([string]$Message = "Update")
$ErrorActionPreference = "Stop"
$repo = "C:\New folder (2)"
$pub = "C:\FollowFK_Data\publish"
$zip = "$env:TEMP\followfk_publish.zip"

Set-Location $repo
if (git status --porcelain -- followfk) { throw "followfk has uncommitted changes: commit them first." }
git archive --format=zip -o $zip HEAD:followfk
if ($LASTEXITCODE -ne 0) { throw "git archive failed" }

# replace everything in the publish copy except its .git folder
Get-ChildItem $pub -Force | Where-Object { $_.Name -ne ".git" } | Remove-Item -Recurse -Force
Expand-Archive $zip -DestinationPath $pub -Force
Remove-Item $zip

Set-Location $pub
# safety net: never publish personal data or secrets (the patterns live outside the repo, one per line)
$block = "C:\FollowFK_Data\secrets\publish_blocklist.txt"
if (-not (Test-Path $block)) { throw "Missing $block" }
$hits = git grep --no-index -l -I -E -f $block -- .
if ($hits) { throw "Personal data or a secret found, not publishing: $hits" }
git add -A
if (-not (git status --porcelain)) { "Nothing new to publish."; exit 0 }
git -c user.name="FollowFK" -c user.email="followfk@users.noreply.github.com" commit -q -m $Message
git push -q origin main
if ($LASTEXITCODE -ne 0) { throw "git push failed" }

# Second free address on GitHub Pages (branch gh-pages = only the web folder). Some internet
# providers cut *.workers.dev over IPv6 in Chrome; github.io works there.
$remote = git remote get-url origin
$gh = Join-Path $env:TEMP "followfk_ghpages"
if (Test-Path $gh) { Remove-Item $gh -Recurse -Force }
Copy-Item (Join-Path $pub "web") $gh -Recurse
Set-Location $gh
git init -q
git checkout -q -b gh-pages
git add -A
git -c user.name="FollowFK" -c user.email="followfk@users.noreply.github.com" commit -q -m $Message
git push -q -f $remote gh-pages
$ghOk = $LASTEXITCODE -eq 0
# Main address https://followfk.github.io = repo FollowFK/followfk.github.io (branch main)
git push -q -f https://github.com/FollowFK/followfk.github.io.git HEAD:main
$ghOk = $ghOk -and ($LASTEXITCODE -eq 0)
Set-Location $repo
Remove-Item $gh -Recurse -Force
"Published: $Message  (about 1 minute)"
if ($ghOk) { "Live on https://followfk.github.io (old addresses forward there)" } else { "GitHub Pages push FAILED" }
