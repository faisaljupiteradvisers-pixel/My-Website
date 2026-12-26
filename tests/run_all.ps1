# Runs all tests side by side (about 1 minute). publish.ps1 calls this: nothing goes live when a test fails.
$t = $PSScriptRoot
$jobs = @(
  (Start-Job -Name "recording" -ArgumentList $t { param($t) python -B "$t\test_recording.py"; "EXIT $LASTEXITCODE" }),
  (Start-Job -Name "login"     -ArgumentList $t { param($t) python -B "$t\test_login.py"; "EXIT $LASTEXITCODE" }),
  (Start-Job -Name "accounts"  -ArgumentList $t { param($t) python -B "$t\test_accounts.py"; "EXIT $LASTEXITCODE" }),
  (Start-Job -Name "website"   -ArgumentList $t { param($t) node "$t\test_web.mjs"; "EXIT $LASTEXITCODE" }),
  (Start-Job -Name "call notes" -ArgumentList $t { param($t) node "$t\test_calls.mjs"; "EXIT $LASTEXITCODE" }),
  (Start-Job -Name "agent"     -ArgumentList $t { param($t) node "$t\test_agent.mjs"; "EXIT $LASTEXITCODE" }),
  (Start-Job -Name "agent flow" -ArgumentList $t { param($t) node "$t\test_agent_flow.mjs"; "EXIT $LASTEXITCODE" }),
  (Start-Job -Name "settings"  -ArgumentList $t { param($t) node "$t\test_settings.mjs"; "EXIT $LASTEXITCODE" }),
  (Start-Job -Name "phone screens" -ArgumentList $t { param($t) $env:PYTHONIOENCODING = "utf-8"; python -B "$t\test_mobile.py"; "EXIT $LASTEXITCODE" })
)
$jobs | Wait-Job -Timeout 180 | Out-Null
$bad = 0
foreach ($j in $jobs) {
  $o = @(Receive-Job $j -ErrorAction SilentlyContinue)
  $n = @($o | Where-Object { "$_" -match "^PASS" }).Count
  if ($o -contains "EXIT 0" -and $n -gt 0 -and -not ($o -match "^FAIL")) { "OK      $($j.Name): $n checks" } else { $bad++; "FAILED  $($j.Name)"; $o | Select-Object -Last 25 }
}
$jobs | Remove-Job -Force
exit $bad