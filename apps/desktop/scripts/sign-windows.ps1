# Signs one file with Azure Artifact Signing. Tauri calls this through
# bundle.windows.signCommand (set by scripts/release/release-config.ts) for
# the app executable, the NSIS installer and its uninstaller. The release
# workflow's "Configure Azure Trusted Signing" step sets the variables.
param(
  [Parameter(Mandatory = $true)]
  [string] $Path
)

$ErrorActionPreference = 'Stop'

foreach ($name in 'SIGNTOOL_PATH', 'AZURE_CODE_SIGNING_DLIB', 'AZURE_METADATA_JSON') {
  if ([string]::IsNullOrWhiteSpace([Environment]::GetEnvironmentVariable($name))) {
    throw "$name is not set; Windows release builds must configure Azure Trusted Signing first"
  }
}

# SHA-384 file and timestamp digests follow Microsoft's RSA-3072/SHA-384 code
# signing direction. Validating them needs Windows 11 or Windows 10 with the
# November 2022 update.
& $env:SIGNTOOL_PATH sign /v /fd sha384 /tr http://timestamp.acs.microsoft.com /td sha384 `
  /dlib $env:AZURE_CODE_SIGNING_DLIB /dmdf $env:AZURE_METADATA_JSON $Path
if ($LASTEXITCODE -ne 0) {
  throw "signtool sign failed with exit code $LASTEXITCODE for $Path"
}

$verification = & $env:SIGNTOOL_PATH verify /pa /all /v $Path | Out-String
$verifyExitCode = $LASTEXITCODE
Write-Host $verification
if ($verifyExitCode -ne 0) {
  throw "signtool verify failed with exit code $verifyExitCode for $Path"
}
if ($verification -notmatch 'Hash of file \(sha384\)' -or
  $verification -match 'Hash of file \((?!sha384\))') {
  throw "signtool verify did not report a SHA-384 file digest for $Path"
}
