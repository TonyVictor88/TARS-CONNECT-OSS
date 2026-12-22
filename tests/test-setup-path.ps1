# Exercise Windows PowerShell 5.1 from a different working directory, without starting any service.
$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$parent = [IO.Path]::GetFullPath([IO.Path]::GetTempPath()).TrimEnd('\', '/')
$name = 'tars-test-' + [guid]::NewGuid().ToString('N')
$work = Join-Path $parent $name
$root = Join-Path $work '[TARS] 工作区'
$files = @('package.json', 'scripts\setup.ps1', 'scripts\doctor.mjs',
           'qq-bridge\config.example.json', 'user-data\persona\instructions.example.md')
try {
  foreach ($rel in $files) {
    $dst = Join-Path $root $rel
    [void][IO.Directory]::CreateDirectory([IO.Path]::GetDirectoryName($dst))
    [IO.File]::Copy((Join-Path $repo $rel), $dst, $false)
  }
  $cfg = Join-Path $root 'qq-bridge\config.json'
  $persona = Join-Path $root 'user-data\persona\instructions.md'
  foreach ($attempt in 1, 2) {
    $result = powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File (Join-Path $root 'scripts\setup.ps1')
    # The partial fixture deliberately lacks the console and its rules.
    if ($LASTEXITCODE -ne 1 -or -not ($result -match 'Summary:')) { throw 'Offline doctor did not report incomplete source' }
    if ($attempt -eq 1) {
      if ([IO.File]::ReadAllText($cfg) -cne [IO.File]::ReadAllText((Join-Path $root $files[3]))) { throw 'Config not initialized' }
      if ([IO.File]::ReadAllText($persona) -cne [IO.File]::ReadAllText((Join-Path $root $files[4]))) { throw 'Persona not initialized' }
      [IO.File]::WriteAllText($cfg, '{"fixture":"edited"}')
      [IO.File]::WriteAllText($persona, 'fixture persona')
    } elseif ([IO.File]::ReadAllText($cfg) -cne '{"fixture":"edited"}' -or [IO.File]::ReadAllText($persona) -cne 'fixture persona') {
      throw 'Overwrote existing settings'
    }
  }
  Write-Host 'TARS-008 literal setup and repeat initialization passed'
} finally {
  if (Test-Path -LiteralPath $work) {
    $path = (Resolve-Path -LiteralPath $work).ProviderPath
    if ([IO.Path]::GetDirectoryName($path) -ne $parent -or [IO.Path]::GetFileName($path) -ne $name) { throw 'Unexpected fixture path' }
    Remove-Item -LiteralPath $path -Recurse -Force
  }
}
# The last invocation above intentionally failed the offline check.
exit 0
