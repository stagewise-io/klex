# Exercises install.ps1's version pruning, leftover cleanup and disk-space
# helpers against a synthetic versions directory. The helpers are loaded from the
# installer's AST, so no download, junction or release is involved and the same
# probe runs under PowerShell 7 on Linux and Windows PowerShell 5.1.
$ErrorActionPreference = 'Stop'
Set-StrictMode -Version 1.0

$repoRoot = Split-Path -Parent $PSScriptRoot
$installerPath = Join-Path $repoRoot 'install.ps1'
$onUnix = [IO.Path]::DirectorySeparatorChar -eq '/'
# Not TEMP on Windows: runners expose it as an 8.3 short path, while process
# paths are always long, so the in-use scan would never match.
$labParent = if ($onUnix -or -not $env:LOCALAPPDATA) { [IO.Path]::GetTempPath() } else { $env:LOCALAPPDATA }
$lab = Join-Path $labParent 'klex-install-prune-e2e'
Remove-Item -LiteralPath $lab -Recurse -Force -ErrorAction SilentlyContinue
New-Item -ItemType Directory -Path $lab -Force | Out-Null

$parseErrors = $null
$ast = [System.Management.Automation.Language.Parser]::ParseFile($installerPath, [ref] $null, [ref] $parseErrors)
if ($parseErrors) { throw 'Installer failed to parse' }
$functions = $ast.FindAll({ param($node) $node -is [System.Management.Automation.Language.FunctionDefinitionAst] }, $false)
foreach ($function in $functions) { . ([scriptblock]::Create($function.Extent.Text)) }
$script:KeepVersions = 3
$script:SpaceMarginBytes = 64MB

$failures = 0
function Assert-Check {
  param([string] $Label, [bool] $Condition)
  if ($Condition) { Write-Host "PASS  $Label" } else { Write-Host "FAIL  $Label"; $script:failures++ }
}

function Get-VersionNames {
  param([string] $VersionsDir)
  return (@(Get-ChildItem -LiteralPath $VersionsDir -Force | ForEach-Object { $_.Name } | Sort-Object) -join ' ')
}

$versions = Join-Path $lab 'versions'
$holder = $null
try {
  Assert-Check 'stable sorts above its nightly' ((Get-ReleaseSortKey '1.2.3') -gt (Get-ReleaseSortKey '1.2.3-nightly20261216c001'))
  Assert-Check 'numeric, not lexical, order' ((Get-ReleaseSortKey '0.10.0') -gt (Get-ReleaseSortKey '0.9.0'))
  Assert-Check 'foreign names are not releases' ($null -eq (Get-ReleaseSortKey 'custom-build'))

  foreach ($name in @('1.0.0', '2.0.0', '3.0.0', '4.0.0', '5.0.0', '6.0.0', '0.9.0', 'custom-build')) {
    New-Item -ItemType Directory -Path (Join-Path $versions $name) -Force | Out-Null
  }
  # A bot that has not restarted since 1.0.0 keeps executing from its directory.
  $sleeper = if ($onUnix) { (Get-Command sleep).Source } else { Join-Path $env:SystemRoot 'System32\ping.exe' }
  $holderExe = Join-Path (Join-Path $versions '1.0.0') ([IO.Path]::GetFileName($sleeper))
  Copy-Item -LiteralPath $sleeper -Destination $holderExe
  if ($onUnix) { & chmod +x $holderExe }
  $holderArgs = if ($onUnix) { @('120') } else { @('-n', '120', '127.0.0.1') }
  $holderOptions = @{ FilePath = $holderExe; ArgumentList = $holderArgs; PassThru = $true }
  if (-not $onUnix) { $holderOptions.WindowStyle = 'Hidden' }
  $holder = Start-Process @holderOptions
  Start-Sleep -Milliseconds 500

  Remove-OldVersions -VersionsDir $versions -CurrentTarget (Join-Path $versions '2.0.0') -PreviousTarget (Join-Path $versions '3.0.0')
  Assert-Check 'keeps newest three, published, rollback and running versions' ((Get-VersionNames $versions) -eq '1.0.0 2.0.0 3.0.0 4.0.0 5.0.0 6.0.0 custom-build')

  Stop-Process -Id $holder.Id -Force
  $holder.WaitForExit()
  $holder = $null
  Remove-OldVersions -VersionsDir $versions -CurrentTarget (Join-Path $versions '6.0.0') -PreviousTarget (Join-Path $versions '5.0.0')
  Assert-Check 'prunes versions nothing needs any more' ((Get-VersionNames $versions) -eq '4.0.0 5.0.0 6.0.0 custom-build')

  New-Item -ItemType Directory -Path (Join-Path $versions '.7.0.0.tmp.2147483647') -Force | Out-Null
  New-Item -ItemType Directory -Path (Join-Path $versions '.prune.0.8.0.2147483647') -Force | Out-Null
  $stale = Join-Path ([IO.Path]::GetTempPath()) "klex-install-e2e-stale-$PID"
  $live = Join-Path ([IO.Path]::GetTempPath()) "klex-install-e2e-live-$PID"
  New-Item -ItemType Directory -Path $stale, $live -Force | Out-Null
  [IO.File]::WriteAllText((Join-Path $stale '.owner-pid'), '2147483647')
  [IO.File]::WriteAllText((Join-Path $live '.owner-pid'), "$PID")
  Remove-StaleInstallLeftovers -VersionsDir $versions -CurrentStaging (Join-Path $lab 'staging')
  Assert-Check 'stale unpack and prune directories are gone' ((Get-VersionNames $versions) -eq '4.0.0 5.0.0 6.0.0 custom-build')
  Assert-Check "a dead run's staging directory is gone" (-not (Test-Path -LiteralPath $stale))
  Assert-Check "a live run's staging directory is kept" (Test-Path -LiteralPath $live)
  Remove-Item -LiteralPath $live -Recurse -Force

  Assert-Check 'a small archive fits' ($null -eq (Get-DiskSpaceShortfall -Root $lab -Staging $lab -ArchiveSize 1024))
  $shortfall = Get-DiskSpaceShortfall -Root $lab -Staging $lab -ArchiveSize ([long]::MaxValue / 8)
  Assert-Check 'an impossible archive names the shortage' ($shortfall -match '^need about \d+ MB in .+, \d+ MB available$')
} finally {
  if ($holder) { Stop-Process -Id $holder.Id -Force -ErrorAction SilentlyContinue }
  Remove-Item -LiteralPath $lab -Recurse -Force -ErrorAction SilentlyContinue
}

if ($failures -gt 0) {
  Write-Host "$failures CHECK(S) FAILED"
  exit 1
}
Write-Host 'ALL CHECKS PASSED'
exit 0
