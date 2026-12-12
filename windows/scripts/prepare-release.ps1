$ErrorActionPreference = 'Stop'

$windowsRoot = Split-Path -Parent $PSScriptRoot
$nsisPatchScript = Join-Path $PSScriptRoot 'patch-nsis-uninstaller.ps1'
& $nsisPatchScript

$stageRoot = Join-Path $windowsRoot '.release-staging'
$resourceRoot = Join-Path $stageRoot 'resources'
# Heavy translate/typography runtime (Python + PyMuPDF/pikepdf, typst, fonts,
# Node RPR engine) ships as a separate on-demand download, not in the installer.
$packRoot = Join-Path $stageRoot 'translate-pack'
$resolvedRoot = [System.IO.Path]::GetFullPath($windowsRoot).TrimEnd('\') + '\'
$resolvedStage = [System.IO.Path]::GetFullPath($stageRoot)
if (-not $resolvedStage.StartsWith($resolvedRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
  throw "Refusing to prepare release outside the Windows workspace: $resolvedStage"
}
if (Test-Path -LiteralPath $stageRoot) {
  Remove-Item -LiteralPath $stageRoot -Recurse -Force
}
New-Item -ItemType Directory -Path $resourceRoot -Force | Out-Null
New-Item -ItemType Directory -Path $packRoot -Force | Out-Null

$python = $env:READX_RELEASE_PYTHON
if (-not $python) { $python = (Get-Command python -ErrorAction Stop).Source }
$pythonInfo = & $python -c 'import sys; print(sys.version_info.major, sys.version_info.minor); print(sys.base_prefix)'
if ($LASTEXITCODE -ne 0 -or $pythonInfo.Count -lt 2) { throw 'Unable to inspect the release Python runtime.' }
$pythonVersion = ($pythonInfo[0] -split '\s+') -join '.'
if ($pythonVersion -notin @('3.11', '3.12')) {
  throw "Release packaging requires Python 3.11 or 3.12; found $pythonVersion."
}
$pythonHome = $pythonInfo[1].Trim()
$env:PIP_CACHE_DIR = Join-Path $windowsRoot '.retain-pip-cache'
$env:TEMP = Join-Path $windowsRoot '.retain-tmp'
$env:TMP = $env:TEMP
$env:npm_config_cache = Join-Path $windowsRoot '.npm-cache'
New-Item -ItemType Directory -Path $env:TEMP -Force | Out-Null
$portablePython = Join-Path $packRoot 'python'
New-Item -ItemType Directory -Path $portablePython -Force | Out-Null
$runtimeFiles = @('python.exe', 'python3.dll', 'python312.dll', 'vcruntime140.dll', 'vcruntime140_1.dll', 'LICENSE.txt')
foreach ($file in $runtimeFiles) {
  $source = Join-Path $pythonHome $file
  if (Test-Path -LiteralPath $source) { Copy-Item -LiteralPath $source -Destination $portablePython -Force }
}
foreach ($directory in @('DLLs', 'Lib')) {
  Copy-Item -Path (Join-Path $pythonHome $directory) -Destination $portablePython -Recurse -Force
}
$baseSitePackages = Join-Path $portablePython 'Lib/site-packages'
if (Test-Path -LiteralPath $baseSitePackages) {
  Remove-Item -LiteralPath $baseSitePackages -Recurse -Force
}
$pythonSite = Join-Path $portablePython 'Lib/site-packages'
New-Item -ItemType Directory -Path $pythonSite -Force | Out-Null
& $python -m pip install --upgrade --only-binary=:all: --disable-pip-version-check --no-warn-script-location `
  --target $pythonSite Pillow==10.4.0 PyMuPDF==1.26.5 pikepdf==10.13.0.post1 requests==2.32.5 urllib3==2.5.0
if ($LASTEXITCODE -ne 0) { throw 'Installing bundled Lee Python wheels failed.' }

# Trim content the bundled pipeline never loads: tk/IDLE/venv bootstrap, doc
# caches, leftover bytecode caches from the host runtime and the wheels.
$pythonPruneDirs = @('tkinter', 'idlelib', 'ensurepip', 'venv', 'turtledemo', 'pydoc_data', 'lib2to3', 'test')
foreach ($name in $pythonPruneDirs) {
  $target = Join-Path $portablePython "Lib/$name"
  if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
}
foreach ($name in @('tk86t.dll', 'tcl86t.dll', '_tkinter.pyd')) {
  $target = Join-Path $portablePython "DLLs/$name"
  if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Force }
}
Get-ChildItem -LiteralPath (Join-Path $portablePython 'Lib') -Directory -Recurse -Filter '__pycache__' -ErrorAction SilentlyContinue |
  Remove-Item -Recurse -Force

$backendSource = Join-Path $windowsRoot 'vendor/retainpdf/backend'
$backendTarget = Join-Path $packRoot 'vendor/retainpdf/backend'
# ReadX only imports these four Python packages at runtime (see scripts/runtime-check.mjs);
# the upstream Rust/Node/ai trees and the duplicated rendering-engine stay out of the installer.
foreach ($backendPackage in @('pipeline', 'translation', 'base', 'math')) {
  Copy-Item -Path (Join-Path $backendSource $backendPackage) -Destination (Join-Path $backendTarget $backendPackage) -Recurse -Force
}
Get-ChildItem -LiteralPath $backendTarget -Directory -Recurse -Filter 'tests' -ErrorAction SilentlyContinue |
  Remove-Item -Recurse -Force
Copy-Item -Path (Join-Path $windowsRoot 'resources/rendering-engine') -Destination (Join-Path $packRoot 'rendering-engine') -Recurse -Force
Copy-Item -Path (Join-Path $windowsRoot 'resources/fonts') -Destination (Join-Path $packRoot 'fonts') -Recurse -Force

# Subset the bundled fonts to the committed academic charset (subset-chars.txt):
# ~50 MB of full Source Han Serif drops to ~10 MB. Coverage for the translation
# overlay is preserved (GB2312 + name/technical supplement + Latin/Greek/
# Cyrillic/math/punctuation); extend subset-chars.txt if documents ever need
# more, then re-run packaging.
$fontToolsTarget = Join-Path $windowsRoot '.retain-pytools'
& $python -m pip install --upgrade --disable-pip-version-check --target $fontToolsTarget 'fonttools'
if ($LASTEXITCODE -ne 0) { throw 'Installing fonttools for font subsetting failed.' }
$charsetFile = Join-Path $windowsRoot 'resources/fonts/subset-chars.txt'
$previousPythonPath = $env:PYTHONPATH
$env:PYTHONPATH = $fontToolsTarget
try {
  Get-ChildItem -LiteralPath (Join-Path $packRoot 'fonts') -Filter 'SourceHanSerifSC-*.otf' -File | ForEach-Object {
    $subsetPath = "$($_.FullName).subset"
    & $python -m fontTools.subset $_.FullName "--text-file=$charsetFile" '--layout-features=*' '--glyph-names' '--notdef-outline' "--output-file=$subsetPath" '--drop-tables+=DSIG'
    if ($LASTEXITCODE -ne 0 -or -not (Test-Path -LiteralPath $subsetPath)) { throw "Font subsetting failed for $($_.Name)." }
    Move-Item -LiteralPath $subsetPath -Destination $_.FullName -Force
    Write-Host "Subset font: $($_.Name)"
  }
}
finally {
  if ($null -ne $previousPythonPath) { $env:PYTHONPATH = $previousPythonPath } else { Remove-Item Env:\PYTHONPATH -ErrorAction SilentlyContinue }
}
$copiedCharset = Join-Path $packRoot 'fonts/subset-chars.txt'
if (Test-Path -LiteralPath $copiedCharset) { Remove-Item -LiteralPath $copiedCharset -Force }

Copy-Item -Path (Join-Path $windowsRoot 'resources/realtime-tex') -Destination (Join-Path $resourceRoot 'realtime-tex') -Recurse -Force
New-Item -ItemType Directory -Path (Join-Path $packRoot 'licenses') -Force | Out-Null
Copy-Item -Path (Join-Path $windowsRoot 'vendor/retainpdf/LICENSE') -Destination (Join-Path $packRoot 'licenses/retainpdf-LICENSE') -Force

$typstVersion = '0.15.1'
$typstArchiveName = "typst-x86_64-pc-windows-msvc.zip"
$typstArchive = Join-Path $env:TEMP $typstArchiveName
$typstUrl = "https://github.com/typst/typst/releases/download/v$typstVersion/$typstArchiveName"
$typstSha256 = '19ce3551153c2fe7ee9fa2f95208310c8f4d3209fedb699e0333faf8913f6736'
Invoke-WebRequest -Uri $typstUrl -OutFile $typstArchive
$sha256 = [System.Security.Cryptography.SHA256]::Create()
$archiveStream = [System.IO.File]::OpenRead($typstArchive)
try {
  $actualTypstSha256 = [BitConverter]::ToString($sha256.ComputeHash($archiveStream)).Replace('-', '').ToLowerInvariant()
}
finally {
  $archiveStream.Dispose()
  $sha256.Dispose()
}
if ($actualTypstSha256 -ne $typstSha256) {
  throw "Typst $typstVersion archive checksum mismatch: $actualTypstSha256"
}
$typstExtract = Join-Path $env:TEMP "typst-$typstVersion"
if (Test-Path -LiteralPath $typstExtract) {
  Remove-Item -LiteralPath $typstExtract -Recurse -Force
}
Expand-Archive -LiteralPath $typstArchive -DestinationPath $typstExtract -Force
$typstExecutable = Get-ChildItem -LiteralPath $typstExtract -Filter typst.exe -File -Recurse | Select-Object -First 1
if (-not $typstExecutable) { throw "Typst $typstVersion archive did not contain typst.exe." }
$typstResource = Join-Path $packRoot 'typst'
New-Item -ItemType Directory -Path $typstResource -Force | Out-Null
Copy-Item -LiteralPath $typstExecutable.FullName -Destination (Join-Path $typstResource 'typst.exe') -Force
$typstLicense = Get-ChildItem -LiteralPath $typstExtract -Filter LICENSE -File -Recurse | Select-Object -First 1
if ($typstLicense) {
  Copy-Item -LiteralPath $typstLicense.FullName -Destination (Join-Path $packRoot 'licenses/typst-LICENSE') -Force
}
$typstNotice = Get-ChildItem -LiteralPath $typstExtract -Filter NOTICE -File -Recurse | Select-Object -First 1
if ($typstNotice) {
  Copy-Item -LiteralPath $typstNotice.FullName -Destination (Join-Path $packRoot 'licenses/typst-NOTICE') -Force
}

New-Item -ItemType Directory -Path (Join-Path $packRoot 'scripts') -Force | Out-Null
Copy-Item -Path (Join-Path $PSScriptRoot 'render-translated-pdf.cjs') -Destination (Join-Path $packRoot 'scripts/render-translated-pdf.cjs') -Force

$nodePackage = Join-Path $packRoot 'package.json'
@'
{
  "private": true,
  "allowScripts": {},
  "dependencies": {
    "fontkit": "2.0.4",
    "mathjax-full": "3.2.1",
    "pdf-lib": "1.17.1"
  }
}
'@ | Set-Content -LiteralPath $nodePackage -Encoding utf8
$npm = (Get-Command npm.cmd -ErrorAction Stop).Source
# npm run exports .npmrc's allow-scripts as an environment setting. New npm
# versions reject that setting on a nested project install; this staging project
# declares its own empty allowScripts policy and never runs dependency scripts.
$inheritedAllowScripts = $env:npm_config_allow_scripts
Remove-Item Env:\npm_config_allow_scripts -ErrorAction SilentlyContinue
try {
  & $npm install --prefix $packRoot --omit=dev --no-audit --no-fund --ignore-scripts
  $runtimeInstallExit = $LASTEXITCODE
}
finally {
  if ($null -ne $inheritedAllowScripts) { $env:npm_config_allow_scripts = $inheritedAllowScripts }
}
if ($runtimeInstallExit -ne 0) { throw 'Installing bundled Node.js rendering dependencies failed.' }

# Ship only what render-translated-pdf.cjs / rpr-retain.js require at runtime:
# mathjax-full/js, pdf-lib/cjs and fontkit. The other builds of both packages
# (es5/mjs/ts/components, browser bundles, sources, TS helpers) are dead weight,
# and the RPR engine never loads mathjax's a11y layer (speech-rule-engine) or
# its context menu (mj-context-menu) — verified against the engine's import
# closure plus a TeX->SVG compile smoke test.
$releaseNodeModules = Join-Path $packRoot 'node_modules'
foreach ($relative in @(
  'mathjax-full/es5', 'mathjax-full/ts', 'mathjax-full/components', 'mathjax-full/mjs',
  'pdf-lib/dist', 'pdf-lib/es', 'pdf-lib/src', 'pdf-lib/ts3.4',
  'speech-rule-engine', 'mj-context-menu'
)) {
  $target = Join-Path $releaseNodeModules $relative
  if (Test-Path -LiteralPath $target) { Remove-Item -LiteralPath $target -Recurse -Force }
}

# Bundle the translate pack: tar.gz + SHA-256 sidecar, uploaded as release
# assets alongside the installer. The desktop shell verifies the hash before
# extracting into %LOCALAPPDATA%\CBCTReading\runtime\translate-pack.
$packVersion = (Get-Content -LiteralPath (Join-Path $windowsRoot 'apps/desktop/package.json') -Raw | ConvertFrom-Json).version
$releaseDir = Join-Path $windowsRoot 'release'
New-Item -ItemType Directory -Path $releaseDir -Force | Out-Null
$packArchive = Join-Path $releaseDir "ReadX-Translate-Pack-win32-x64-$packVersion.tar.gz"
if (Test-Path -LiteralPath $packArchive) { Remove-Item -LiteralPath $packArchive -Force }
& $python -c "import os, sys, tarfile; src, dst = sys.argv[1], sys.argv[2]; tf = tarfile.open(dst, 'w:gz'); tf.add(os.path.join(src, 'translate-pack'), arcname='translate-pack'); tf.close()" $stageRoot $packArchive
if ($LASTEXITCODE -ne 0) { throw "Building the translate pack archive failed (exit $LASTEXITCODE)." }
$packHasher = [System.Security.Cryptography.SHA256]::Create()
$packStream = [System.IO.File]::OpenRead($packArchive)
try {
  $packSha256 = [BitConverter]::ToString($packHasher.ComputeHash($packStream)).Replace('-', '').ToLowerInvariant()
}
finally {
  $packStream.Dispose()
  $packHasher.Dispose()
}
Set-Content -LiteralPath "$packArchive.sha256" -Value $packSha256 -Encoding ascii

Write-Host "Translate pack prepared: $packArchive ($packSha256)"
Write-Host "Release runtime prepared: $resourceRoot"
