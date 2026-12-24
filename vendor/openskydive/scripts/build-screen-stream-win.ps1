# Builds the Windows screen stream helper (bridge/native/screen-stream-win) that
# bridge/openskydive_bridge/screen_stream.py starts.
# Output: build/native/screen-stream-win/openskydive-screen-stream.exe (Windows 10 2004 or later: the helper
# turns the cursor off in the capture, which the WinRT metadata has from 2004).
#
# Needs nothing to install: it compiles with the .NET Framework 4.8 C# compiler that ships with Windows, against
# the WinRT metadata in System32\WinMetadata, as the openJiuwen computer-use driver builds its capture worker.
$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
$framework = Join-Path $env:WINDIR "Microsoft.NET\Framework64\v4.0.30319"
$compiler = Join-Path $framework "csc.exe"
$metadata = Join-Path $env:WINDIR "System32\WinMetadata"
$references = @(
    "System.dll", "System.Core.dll", "System.Web.Extensions.dll",
    "System.Runtime.WindowsRuntime.dll", "System.Runtime.InteropServices.WindowsRuntime.dll", "System.Runtime.dll"
) | ForEach-Object { Join-Path $framework $_ }
$references += @("Windows.Foundation.winmd", "Windows.Graphics.winmd") | ForEach-Object { Join-Path $metadata $_ }
foreach ($path in @($compiler) + $references) {
    if (-not (Test-Path -LiteralPath $path -PathType Leaf)) {
        Write-Error "Missing $path. The screen stream needs Windows 10 2004 or later with .NET Framework 4.8."
    }
}
$out = Join-Path $root "build\native\screen-stream-win"
New-Item -ItemType Directory -Force -Path $out | Out-Null
$exe = Join-Path $out "openskydive-screen-stream.exe"
$arguments = @("/nologo", "/target:exe", "/platform:x64", "/optimize+", "/out:$exe") +
    ($references | ForEach-Object { "/reference:$_" }) +
    @((Join-Path $root "bridge\native\screen-stream-win\ScreenStream.cs"))
& $compiler @arguments
if ($LASTEXITCODE -ne 0) { Write-Error "csc.exe failed ($LASTEXITCODE)" }
Write-Output $exe
