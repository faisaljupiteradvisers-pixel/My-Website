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
powershell -NoProfile -ExecutionPolicy Bypass -File followfk\tests\run_all.ps1
if ($LASTEXITCODE -ne 0) { throw "A test failed: nothing was published." }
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
# nothing changed = still push: the last upload may have failed after its commit
if (git status --porcelain) { git -c user.name="FollowFK" -c user.email="followfk@users.noreply.github.com" commit -q -m $Message }
git push -q origin main
if ($LASTEXITCODE -ne 0) { throw "git push failed" }

# Website: https://followfk.github.io = repo FollowFK/followfk.github.io (branch main = the web folder).
# A lasting local copy keeps its history, so only changed files are uploaded (the 24 MB recorder only when it changes).
# The old address (faisaljupiteradvisers-pixel.github.io/My-Website, branch gh-pages) is no longer updated:
# its go.js already forwards every visitor to the new address.
$site = "C:\FollowFK_Data\site"
if (-not (Test-Path (Join-Path $site ".git"))) {
    New-Item -ItemType Directory -Force $site | Out-Null
    Set-Location $site
    git init -q; git checkout -q -b main
}
robocopy (Join-Path $pub "web") $site /MIR /XD .git /NFL /NDL /NJH /NJS /NP | Out-Null
Set-Location $site
git add -A
if (git status --porcelain) { git -c user.name="FollowFK" -c user.email="followfk@users.noreply.github.com" commit -q -m $Message }
git push -q -f https://github.com/FollowFK/followfk.github.io.git main
$ghOk = $LASTEXITCODE -eq 0
Set-Location $repo
"Published: $Message  (about 1 minute)"
if ($ghOk) { "Live on https://followfk.github.io" } else { "GitHub Pages push FAILED" }