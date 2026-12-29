# Dot-sourced by .github/workflows/autostart.yml.
function Wait-Health([string]$Port, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    try {
      $b = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3
      if ($b) { Write-Host "port ${Port}: /health ok"; return $b }
    } catch { Start-Sleep -Seconds 1 }
  }
  throw "port ${Port}: /health did not answer within ${Seconds}s"
}
function Wait-Down([string]$Port, [int]$Seconds) {
  $deadline = (Get-Date).AddSeconds($Seconds)
  while ((Get-Date) -lt $deadline) {
    try { Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 2 | Out-Null; Start-Sleep -Seconds 1 }
    catch { Write-Host "port ${Port}: down"; return }
  }
  throw "port ${Port} still answers after ${Seconds}s"
}
