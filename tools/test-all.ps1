# 一次跑完记忆核心全部测试，只输出结果摘要。
# 用法: pwsh -NoProfile -File tools/test-all.ps1

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot

$node = $env:TEST_NODE
if (-not $node) {
  $candidate = Get-ChildItem 'C:\Program Files\WindowsApps\OpenAI.Codex_*\app\resources\cua_node\bin\node.exe' -ErrorAction SilentlyContinue |
    Sort-Object FullName -Descending | Select-Object -First 1
  if ($candidate) { $node = $candidate.FullName }
}
if (-not $node) { $node = (Get-Command node -ErrorAction SilentlyContinue).Source }
if (-not $node) { throw '没找到 Node，可设置 TEST_NODE 指向 node.exe' }

$results = foreach ($test in Get-ChildItem (Join-Path $root 'tools') -Filter 'test-*.ts' -Name | Sort-Object) {
  $output = & $node --experimental-transform-types --no-warnings (Join-Path $root "tools/$test") 2>&1
  $summary = @($output | Select-String -Pattern '全部通过|项失败')
  if (-not $summary.Count) { $summary = @($output | Select-Object -Last 1) }
  [pscustomobject]@{
    Test = $test
    Exit = $LASTEXITCODE
    Fails = @($output | Select-String -Pattern '^FAIL').Count
    Summary = $summary[-1]
  }
}

foreach ($r in $results) {
  '{0,-18} {1,-4} {2}' -f $r.Test, $(if ($r.Exit -eq 0) { 'OK' } else { 'FAIL' }), $r.Summary
}

$failed = @($results | Where-Object { $_.Exit -ne 0 })

if ($failed.Count) {
  "`n失败: " + (($failed | ForEach-Object Test) -join ', ')
  exit 1
}
"`n全部通过（$($results.Count) 个测试文件）"
