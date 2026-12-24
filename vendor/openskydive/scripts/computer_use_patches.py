"""Applies scripts/computer-use-patches/*.patch to a computer-use checkout, and tells its own changes from theirs.

The setup scripts and the runtime bundlers of all three systems run this, so the driver is patched the same way
everywhere. It uses git apply, which every setup has (the checkout is a git checkout) and which reads and writes
files through git's own line-ending conversion, so a Windows checkout with core.autocrlf is patched like any other.

Usage: computer_use_patches.py ref                     print the driver commit for this platform
       computer_use_patches.py apply <checkout>        patch it; a checkout already patched is left as it is
       computer_use_patches.py own-changes <checkout>  exit 0 if it has changes other than the patches, 1 if not,
                                                       2 if that cannot be told (the caller stops)
       computer_use_patches.py restore <checkout>      undo the patches (only when own-changes says there are none)

Each patch is applied in name order. A patch that does not apply stops with its name and git's reason: nothing is
skipped silently. A patch whose note says "Not for: <commit>" is left out on that commit, and apply says so. The tree the patches make is recorded in the checkout (PATCHED_REF), so that a later setup still
knows them for the patches' edits after this folder's patches have changed.
"""

from __future__ import annotations

import os
import subprocess
import sys
import tempfile
from pathlib import Path

PATCHES = Path(__file__).resolve().parent / "computer-use-patches"
PATCHED_REF = "refs/openskydive/patched"


class PatchError(Exception):
    pass


def driver_ref(platform: str = sys.platform) -> str:
    """Use the same pin for setup, installers and the matching CI runner."""
    path = Path(__file__).with_name("computer-use.ref")
    pins = dict(line.split("=", 1) for line in path.read_text(encoding="utf-8").splitlines()
                if line and not line.startswith("#"))
    return pins.get("linux_ref", pins["ref"]) if platform.startswith("linux") else pins["ref"]


def patches() -> list[Path]:
    return sorted(PATCHES.glob("*.patch"))


def not_for(patch: Path) -> "set[str]":
    """The driver commits the patch's note says to leave it out on ("Not for: <full commit> (why)")."""
    note = patch.read_text(encoding="utf-8").split("diff --git", 1)[0]
    return {line.split()[2] for line in note.splitlines() if line.startswith("Not for: ") and len(line.split()) > 2}


def git(checkout: Path, *args: str, index: "str | None" = None, check: bool = True,
        patch: "Path | None" = None) -> subprocess.CompletedProcess:
    """git in the checkout; ``patch`` is given to it on stdin (``git apply`` with no file reads stdin)."""
    # git's own variables (GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, ...) from whatever ran this would point these
    # commands at another repository or index: only the checkout's own, and the index given here.
    env = {name: value for name, value in os.environ.items() if not name.startswith("GIT_")}
    if index is not None:
        env["GIT_INDEX_FILE"] = index
    # LF line ends whatever the openSkydive checkout did to the file (.gitattributes keeps them LF; a copy made
    # some other way may not): git compares a patch with the driver's files as git stores them, LF.
    data = None if patch is None else patch.read_bytes().replace(b"\r\n", b"\n")
    r = subprocess.run(["git", "-C", str(checkout), *args], env=env, input=data, capture_output=True)
    r.stdout = r.stdout.decode("utf-8", "replace")
    r.stderr = r.stderr.decode("utf-8", "replace")
    if check and r.returncode:
        raise PatchError(f"git {' '.join(args)} failed in {checkout}: {r.stderr.strip()}")
    return r


def reason(r: subprocess.CompletedProcess) -> str:
    return (r.stderr or r.stdout).strip() or f"git apply exited with {r.returncode}"


class Checkout:
    def __init__(self, path: Path):
        self.path = path
        self.tmp = tempfile.TemporaryDirectory(prefix="cu-patches-")

    def __enter__(self) -> "Checkout":
        return self

    def __exit__(self, *exc) -> None:
        self.tmp.cleanup()

    def patches(self) -> list[Path]:
        """The patches for the commit that is checked out."""
        head = git(self.path, "rev-parse", "HEAD").stdout.strip()
        return [patch for patch in patches() if head not in not_for(patch)]

    def patched_tree(self) -> str:
        """The tree of HEAD with every patch for it applied, made in an index of its own: the checkout is not touched."""
        index = os.path.join(self.tmp.name, "patched")
        git(self.path, "read-tree", "HEAD", index=index)
        for patch in self.patches():
            r = git(self.path, "apply", "--cached", patch=patch, index=index, check=False)
            if r.returncode:
                raise PatchError(self.why_not(patch, index, r))
        return git(self.path, "write-tree", index=index).stdout.strip()

    def why_not(self, patch: Path, index: str, r: subprocess.CompletedProcess) -> str:
        """Why a patch does not apply to HEAD, and what to do: upstream already has it (delete the patch), the patch
        was made for another commit (make it again), or neither (git's reason)."""
        head = git(self.path, "rev-parse", "HEAD").stdout.strip()
        where = f"computer-use {head[:7]}"
        if git(self.path, "apply", "--cached", "--reverse", "--check", patch=patch, index=index,
               check=False).returncode == 0:
            return (f"The patch {patch.name} is already in {where}: upstream has this change. Delete the patch "
                    f"(scripts/computer-use-patches/README.md).")
        pins = tuple(line.split(":", 1)[1].split()[0] for line in patch.read_text(encoding="utf-8").splitlines()
                     if line.startswith(("Driver commit:", "Linux driver commit:")) and line.split(":", 1)[1].split())
        if pins and not head.startswith(pins):
            made_for = " or ".join(pin[:7] for pin in pins)
            return (f"The patch {patch.name} was made for computer-use {made_for}, not {where}, and does not "
                    f"apply to it: {reason(r)}. If upstream fixed this another way, delete the patch; otherwise make "
                    f"it again for {head[:7]} (scripts/computer-use-patches/README.md).")
        return f"The patch {patch.name} does not apply to {where}: {reason(r)}"

    def recorded_tree(self) -> "str | None":
        r = git(self.path, "rev-parse", "-q", "--verify", f"{PATCHED_REF}^{{tree}}", check=False)
        return r.stdout.strip() or None

    def index_is_head(self) -> bool:
        return git(self.path, "diff", "--cached", "--quiet", "HEAD", check=False).returncode == 0

    def matches(self, tree: str) -> bool:
        """The files the tree holds are in the checkout as the tree has them, and nothing is staged."""
        if not self.index_is_head():
            return False
        index = os.path.join(self.tmp.name, "match")
        git(self.path, "read-tree", tree, index=index)
        return git(self.path, "diff", "--quiet", index=index, check=False).returncode == 0

    def head_tree(self) -> str:
        return git(self.path, "rev-parse", "HEAD^{tree}").stdout.strip()

    def known_trees(self) -> list[str]:
        """HEAD, the tree an earlier setup recorded, and the tree this folder's patches make (if they apply)."""
        trees = [self.head_tree()]
        recorded = self.recorded_tree()
        if recorded:
            trees.append(recorded)
        try:
            trees.append(self.patched_tree())
        except PatchError:
            pass
        return trees

    def own_changes(self) -> bool:
        return not any(self.matches(tree) for tree in self.known_trees())

    def restore(self) -> None:
        if self.own_changes():
            raise PatchError(f"{self.path} has changes of its own; not restoring it.")
        head = self.head_tree()
        # Files a patch added are not tracked by HEAD, so a reset leaves them: remove them first. A file is a patch's
        # if it is as any known tree has it (the recorded tree may be older than the checkout); else it is the
        # user's own, and nothing is undone.
        made: dict[str, set[str]] = {}
        for tree in self.known_trees()[1:]:
            added = git(self.path, "diff", "--name-only", "--no-renames", "--diff-filter=A", head, tree).stdout
            for name in added.splitlines():
                made.setdefault(name, set()).add(git(self.path, "rev-parse", f"{tree}:{name}").stdout.strip())
        present = [name for name in made if (self.path / name).exists()]
        for name in present:
            there = git(self.path, "hash-object", f"--path={name}", "--", name).stdout.strip()
            if there not in made[name]:
                raise PatchError(f"{self.path / name} is not a file a patch added, so it is the user's own; not "
                                 f"restoring {self.path}.")
        for name in present:
            (self.path / name).unlink()
        git(self.path, "reset", "-q", "--hard", "HEAD")

    def apply(self) -> list[str]:
        """Patches the checkout; says what it did with each patch. Raises PatchError naming a patch that fails."""
        expected = self.patched_tree()
        ours = self.patches()
        done = [f"{p.name}: not for this commit" for p in patches() if p not in ours]
        if self.matches(expected):
            done += [f"{p.name}: already applied" for p in ours]
        elif self.matches(self.head_tree()) or (self.recorded_tree() and self.matches(self.recorded_tree())):
            # Unpatched, or patched by an earlier setup with patches that have changed since: start from HEAD.
            self.restore()
            for patch in ours:
                r = git(self.path, "apply", patch=patch, check=False)
                if r.returncode:
                    raise PatchError(f"The patch {patch.name} does not apply in {self.path}: {reason(r)}")
                done.append(f"{patch.name}: applied")
        else:
            # A checkout with edits of its own (one named by hand): apply what is not in it yet, keep the rest.
            for patch in ours:
                if git(self.path, "apply", "--check", patch=patch, check=False).returncode == 0:
                    git(self.path, "apply", patch=patch)
                    done.append(f"{patch.name}: applied")
                elif git(self.path, "apply", "--reverse", "--check", patch=patch, check=False).returncode == 0:
                    done.append(f"{patch.name}: already applied")
                else:
                    r = git(self.path, "apply", "--check", patch=patch, check=False)
                    raise PatchError(f"The patch {patch.name} does not apply in {self.path}, which has changes of "
                                     f"its own: {reason(r)}")
        git(self.path, "update-ref", PATCHED_REF, expected)
        return sorted(done)  # by patch name


def main(argv: list[str]) -> int:
    if argv[1:] == ["ref"]:
        print(driver_ref())
        return 0
    if len(argv) != 3 or argv[1] not in ("apply", "own-changes", "restore"):
        print(__doc__.split("\n\n")[2], file=sys.stderr)
        return 2
    command, path = argv[1], Path(argv[2]).resolve()
    try:
        with Checkout(path) as checkout:
            if command == "own-changes":
                try:
                    return 0 if checkout.own_changes() else 1
                except PatchError as e:
                    print(f"Could not tell the computer-use checkout's own changes from the patches'. {e}",
                          file=sys.stderr)
                    return 2
            if command == "restore":
                checkout.restore()
                return 0
            for line in checkout.apply():
                print(f"computer-use patch {line}")
            return 0
    except PatchError as e:
        print(f"Patching computer-use failed. {e}", file=sys.stderr)
        print(f"The patches are in {PATCHES}; see the note at the top of each.", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main(sys.argv))
