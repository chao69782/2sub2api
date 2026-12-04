param(
  [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$AdminPassword,
  [Parameter(Mandatory = $true)][ValidateNotNullOrEmpty()][string]$Sub2APIAdminKey,
  [string]$Sub2APIBaseUrl = 'http://host.docker.internal:8080/api/v1'
)

$ErrorActionPreference = 'Stop'
$ProjectRoot = Split-Path -Parent $PSScriptRoot
$ConfigTarget = Join-Path $ProjectRoot 'config.yaml'
if (Test-Path -LiteralPath $ConfigTarget) {
  throw 'config.yaml 已存在，拒绝覆盖。请直接编辑该文件，并保留原有主密钥和会话密钥。'
}

function New-RandomBase64([int]$ByteCount) {
  $Bytes = New-Object byte[] $ByteCount
  $Generator = [Security.Cryptography.RandomNumberGenerator]::Create()
  try { $Generator.GetBytes($Bytes) } finally { $Generator.Dispose() }
  return [Convert]::ToBase64String($Bytes)
}

$Config = Get-Content -LiteralPath (Join-Path $ProjectRoot 'config.example.yaml') -Raw -Encoding utf8
$Values = @{
  password = $AdminPassword
  master_key = New-RandomBase64 32
  session_secret = New-RandomBase64 48
  admin_key = $Sub2APIAdminKey
  base_url = $Sub2APIBaseUrl
}
foreach ($Name in $Values.Keys) {
  $Pattern = '(?m)^  ' + [regex]::Escape($Name) + ':.*$'
  $Replacement = '  ' + $Name + ': ' + (ConvertTo-Json -InputObject $Values[$Name] -Compress)
  $Config = [regex]::Replace($Config, $Pattern, [System.Text.RegularExpressions.MatchEvaluator]{ param($Match) $Replacement })
}
[IO.File]::WriteAllText($ConfigTarget, $Config, [Text.UTF8Encoding]::new($false))
Write-Host 'config.yaml 已创建，所有密钥均保存在此文件。请检查 Sub2API 地址后按照 DEPLOYMENT.md 启动。'
