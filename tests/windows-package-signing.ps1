param([Parameter(Mandatory)][string]$Installer)

$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'Run this rehearsal on a disposable GitHub-hosted Windows runner.'
}

$work = Join-Path $env:RUNNER_TEMP ("openborg-signing-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $work | Out-Null
$certificate = $null
try {
  $copy = Join-Path $work 'OpenBorg-test.exe'
  Copy-Item -LiteralPath $Installer -Destination $copy
  $certificate = New-SelfSignedCertificate -Type CodeSigningCert -Subject 'CN=OpenBorg CI signing rehearsal' `
    -CertStoreLocation Cert:\CurrentUser\My -NotAfter (Get-Date).AddHours(1)
  $publicCertificate = Join-Path $work 'test.cer'
  Export-Certificate -Cert $certificate -FilePath $publicCertificate | Out-Null
  Write-Output 'Trusting the temporary signing certificate on the disposable runner.'
  Import-Certificate -FilePath $publicCertificate -CertStoreLocation Cert:\LocalMachine\Root -Confirm:$false | Out-Null
  Write-Output 'Signing the temporary installer copy.'
  Set-AuthenticodeSignature -LiteralPath $copy -Certificate $certificate -HashAlgorithm SHA256 | Out-Null
  $signature = Get-AuthenticodeSignature -LiteralPath $copy
  if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Thumbprint -ne $certificate.Thumbprint) {
    throw "Rehearsal signature verification failed: $($signature.Status)"
  }

  # The DOS stub starts after the 64-byte DOS header and is covered by Authenticode.
  $stream = [IO.File]::Open($copy, 'Open', 'ReadWrite')
  try {
    $stream.Position = 64
    $original = $stream.ReadByte()
    if ($original -lt 0) { throw 'Installer does not have a DOS stub.' }
    $stream.Position = 64
    $stream.WriteByte([byte]($original -bxor 1))
  } finally {
    $stream.Dispose()
  }
  $tampered = Get-AuthenticodeSignature -LiteralPath $copy
  if ($tampered.Status -ne 'HashMismatch') { throw "Modified installer returned $($tampered.Status)" }
  Write-Output 'Verified Authenticode signing and rejection of modified installer bytes.'
} finally {
  if ($certificate) {
    Remove-Item -LiteralPath "Cert:\LocalMachine\Root\$($certificate.Thumbprint)" -ErrorAction SilentlyContinue
    Remove-Item -LiteralPath "Cert:\CurrentUser\My\$($certificate.Thumbprint)" -DeleteKey -ErrorAction SilentlyContinue
  }
  Remove-Item -LiteralPath $work -Recurse -Force
}
