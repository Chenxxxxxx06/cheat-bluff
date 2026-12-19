[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$SourceDirectory
)

$ErrorActionPreference = 'Stop'
$projectRoot = Split-Path -Parent $PSScriptRoot
$source = (Resolve-Path -LiteralPath $SourceDirectory).Path
$target = Join-Path $projectRoot 'resources\ocr-runtime'

foreach ($name in @('python', 'model-cache')) {
  $sourcePath = Join-Path $source $name
  if (-not (Test-Path -LiteralPath $sourcePath)) {
    throw "OCR runtime source is missing '$name': $sourcePath"
  }
  $targetPath = Join-Path $target $name
  if (Test-Path -LiteralPath $targetPath) {
    Remove-Item -LiteralPath $targetPath -Recurse -Force
  }
  Copy-Item -LiteralPath $sourcePath -Destination $targetPath -Recurse -Force
}

$required = @(
  'python\python.exe',
  'model-cache\official_models\PP-OCRv5_mobile_det\inference.json',
  'model-cache\official_models\PP-OCRv5_mobile_rec\inference.json'
)
foreach ($relative in $required) {
  if (-not (Test-Path -LiteralPath (Join-Path $target $relative))) {
    throw "Restored OCR runtime is incomplete: $relative"
  }
}

Write-Host "OCR runtime restored to $target" -ForegroundColor Green
Write-Host 'Run npm run test:ocr to verify it.' -ForegroundColor Green
