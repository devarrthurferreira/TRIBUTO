param(
  [Parameter(Mandatory = $true)][string]$ApkSignerJar,
  [Parameter(Mandatory = $true)][string]$KeyStore,
  [Parameter(Mandatory = $true)][string]$PasswordFile,
  [Parameter(Mandatory = $true)][string]$UnsignedApk,
  [Parameter(Mandatory = $true)][string]$OutputApk,
  [string]$Java = 'java'
)
$ErrorActionPreference = 'Stop'
$previousPassword = $env:TWA_STORE_PASS
try {
  $env:TWA_STORE_PASS = [System.IO.File]::ReadAllText((Resolve-Path -LiteralPath $PasswordFile)).Trim()
  & $Java -jar $ApkSignerJar sign --ks $KeyStore --ks-key-alias diretoria `
    --ks-pass env:TWA_STORE_PASS --key-pass env:TWA_STORE_PASS `
    --v1-signing-enabled false --v2-signing-enabled true --v3-signing-enabled true `
    --out $OutputApk $UnsignedApk
  if ($LASTEXITCODE -ne 0) { throw 'Falha na assinatura do APK.' }
  & $Java -jar $ApkSignerJar verify --print-certs $OutputApk
  if ($LASTEXITCODE -ne 0) { throw 'Falha na verificação do APK.' }
} finally {
  $env:TWA_STORE_PASS = $previousPassword
}
