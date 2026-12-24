# Installs the bridge and the openJiuwen computer-use agent it drives (Windows).
param([string]$CuDir = "$env:USERPROFILE\.openskydive\computer-use")
$ErrorActionPreference = "Stop"
$Root = Split-Path -Parent $PSScriptRoot
if (-not (Get-Command uv -ErrorAction SilentlyContinue)) { throw "uv is needed: https://docs.astral.sh/uv/" }
foreach ($tool in @("git", "cargo")) {
  if (-not (Get-Command $tool -ErrorAction SilentlyContinue)) { throw "$tool is needed for Windows setup." }
}
# The default checkout is kept at the commit in scripts\computer-use.ref, the one the installers ship.
# A checkout passed as -CuDir is used as it is.
function CuValue([string]$key) {
  ((Get-Content (Join-Path $PSScriptRoot "computer-use.ref")) | Where-Object { $_ -match "^$key=" }) -replace "^$key=", ""
}
# A relative folder is the same folder after Push-Location below (.NET's own current folder is not PowerShell's).
$CuDir = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine((Get-Location).ProviderPath, $CuDir))
$CuRepo = CuValue "repo"
$CuRef = CuValue "ref"
# Applies scripts\computer-use-patches and tells the user's own changes from the patches' (see the script).
# Python from uv, which setup needs anyway: Windows has no python3 of its own.
function Patches {
  uv run -q --no-project --python 3.12 python (Join-Path $PSScriptRoot "computer_use_patches.py") @args
}
# Changes other than the patches an earlier setup applied.
# Exit code 2: it cannot be told, which is no answer: setup stops rather than move or keep the checkout on a guess.
function OwnChanges {
  Patches own-changes $CuDir | Out-Null
  # Anything but 0 or 1, a crash's negative code included.
  if ($LASTEXITCODE -ne 0 -and $LASTEXITCODE -ne 1) { throw "Setup stops: $CuDir is neither moved nor patched." }
  $LASTEXITCODE -eq 0
}
# Setup marks the commit it checked out, so commits made on top of it are known as the user's own.
$SetupMark = "refs/openskydive/setup/head"
function FetchRef {
  git -C $CuDir fetch -q --depth 1 $CuRepo $CuRef; if ($LASTEXITCODE) { throw "Fetching computer-use failed." }
  git -C $CuDir checkout -q FETCH_HEAD; if ($LASTEXITCODE) { throw "Checking out computer-use failed." }
  git -C $CuDir update-ref $SetupMark HEAD; if ($LASTEXITCODE) { throw "Recording computer-use revision failed." }
}
# Commits reachable from HEAD but from no remote branch and from no commit setup checked out.
# A checkout an earlier setup made has no mark, but its FETCH_HEAD is the commit it fetched.
function OwnCommits {
  $fetched = @(git -C $CuDir rev-parse -q --verify FETCH_HEAD)
  [bool](git -C $CuDir rev-list -n 1 HEAD --not --remotes --glob=refs/openskydive/setup @fetched)
}
# Test-Path is true for a git worktree's .git file too.
if (-not (Test-Path "$CuDir\.git")) {
  if ((Test-Path $CuDir) -and (Get-ChildItem -Force $CuDir | Select-Object -First 1)) {
    throw "$CuDir is not a git checkout and is not empty, so computer-use is not fetched into it. Name an empty folder or a computer-use checkout."
  }
  $madeDir = -not (Test-Path $CuDir)
  New-Item -ItemType Directory -Force $CuDir | Out-Null
  git init -q $CuDir; if ($LASTEXITCODE) { throw "git init failed." }
  try { FetchRef } catch {
    if (git -C $CuDir rev-parse -q --verify HEAD) {
      # Checked out, then failed (a hook, say): the next setup goes on from here.
      throw "Checking out computer-use $($CuRef.Substring(0, 7)) into $CuDir failed. Run setup again, or remove it to start over."
    }
    # Nothing checked out: remove the empty repository, which would stop every later setup.
    try { Remove-Item -Recurse -Force "$CuDir\.git" } catch { throw "Could not remove $CuDir\.git; remove it by hand. $_" }
    # Only a folder setup made and left empty; -Recurse is not needed, so nothing asks to confirm.
    if ($madeDir -and -not (Get-ChildItem -Force $CuDir | Select-Object -First 1)) { Remove-Item -Force $CuDir -ErrorAction SilentlyContinue }
    throw
  }
} elseif (-not (git -C $CuDir rev-parse -q --verify HEAD)) {
  # A checkout with no commit yet, as an earlier fetch that failed could leave: nothing in it to keep.
  FetchRef
} elseif ((git -C $CuDir rev-parse HEAD) -ne $CuRef) {
  if ($PSBoundParameters.ContainsKey("CuDir")) {
    Write-Host "Note: $CuDir is not at computer-use $($CuRef.Substring(0, 7)), the commit openSkydive is tested with; using it as it is."
  } elseif (OwnChanges) {
    throw "$CuDir has changes of its own, so it is not moved to computer-use $($CuRef.Substring(0, 7)). Keep them by passing -CuDir $CuDir; or remove it to start over."
  } elseif (OwnCommits) {
    throw "$CuDir has commits of its own, so it is not moved to computer-use $($CuRef.Substring(0, 7)). Keep them by passing -CuDir $CuDir; or remove it to start over."
  } else {
    Write-Host "Moving $CuDir to computer-use $($CuRef.Substring(0, 7)), the commit openSkydive is tested with."
    # Only the patches' edits; patched again below.
    Patches restore $CuDir; if ($LASTEXITCODE) { throw "Undoing the computer-use patches in $CuDir failed." }
    FetchRef
  }
}
if ((git -C $CuDir rev-parse HEAD) -eq $CuRef) {
  git -C $CuDir update-ref $SetupMark HEAD
  if ($LASTEXITCODE) { throw "Recording computer-use revision failed." }
}
Push-Location "$Root\bridge"
try {
  if (-not (Test-Path .venv)) {
    uv venv --python 3.12
    if ($LASTEXITCODE) { throw "Creating the bridge environment failed." }
  }
  Patches apply $CuDir; if ($LASTEXITCODE) { throw "Patching computer-use failed; see above." }
  uv pip install --python .venv -e ".[dev,mcp,live,local-words]" -e "$CuDir[agent]" opentelemetry-exporter-otlp-proto-common
  if ($LASTEXITCODE) { throw "Installing bridge dependencies failed." }
  Push-Location $CuDir
  try {
    & "$Root\bridge\.venv\Scripts\computer-use-build.exe"
    if ($LASTEXITCODE) { throw "Building computer-use failed." }
  } finally { Pop-Location }
  & "$Root\scripts\build-screen-stream-win.ps1"
  if ($LASTEXITCODE) { throw "Building the screen stream helper failed." }
} finally { Pop-Location }
Write-Host "Done."
