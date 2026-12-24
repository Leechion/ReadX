"""The local model's files: where they are, that they are the pinned ones, and the only ones loaded.

Every backend (MLX, PyTorch) reads the same files of ``REPO`` at ``REVISION``. They are never
downloaded here (``docs/local-model.md`` gives the command). Before a backend loads:

* **Each file in the manifest is checked by its content**: size, then SHA-256 of what is in it,
  whether it is a plain file or a link (the Hugging Face cache links each file to a blob). The
  4.5 GB weights take seconds to hash, so a file's result is kept in ``verified.json`` next to
  the staged folder, under its resolved path, size and modification time; a file that changed in
  any of these is hashed again.
* **Only those files are loaded.** They are linked into a folder of their own (``stage``) and the
  backend loads that folder, so nothing else lying next to them (another ``*.safetensors``, an
  index file, a different tokenizer) can be picked up by a loader that globs or looks for
  optional files.
"""

import hashlib
import json
import os
import shutil
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Mapping

REPO = "microsoft/GUI-Actor-2B-Qwen2-VL"
REVISION = "8f87b366d004425a9823502553e2097c71116ece"
WEIGHTS_FILE = "model.safetensors"
WEIGHTS_SETTING = "OPENSKYDIVE_LOCATE_WEIGHTS"
GUIDE = "https://github.com/ThinkFlowLab/openSkydive/blob/main/docs/local-model.md"
DOCS = f"{GUIDE}#2-download-the-files-about-45-gb-at-the-pinned-revision"


@dataclass(frozen=True)
class Pinned:
    size: int
    sha256: str


# What the backends load, as revision 8f87b366 has it (sizes and SHA-256 of each file's content).
MANIFEST: Mapping[str, Pinned] = {
    WEIGHTS_FILE: Pinned(4454990312, "63c798ba4fe73c9a92c4d15fa58ca9739774d83bfcd7911d5d2c58310fbd9146"),
    "config.json": Pinned(1460, "9257be0c7c2905e7c073f1e488815f4d707535db8ab3c5f5b38c6e790a0b2da4"),
    "generation_config.json": Pinned(249, "e7da972e1e717370381c36eecc02319affb659798b25c6b9fef74d7f8938d4cd"),
    "preprocessor_config.json": Pinned(498, "513a895f4d02f1d630218a522187abf10b3a336dae4e4b3ebe51a091744bb10e"),
    "chat_template.json": Pinned(1049, "94174d7176c52a7192f96fc34eb2cf23c7c2059d63cdbfadca1586ba89731fb7"),
    "tokenizer.json": Pinned(11421331, "9ca6580f6054f3fd7a7bd12c9a6319757c8e6f1106844b6fc595aebca7e9c9dd"),
    "tokenizer_config.json": Pinned(5074, "ac7851bf5d6a7cdf324a9bd5e96eae93e4ccf9838eb9589e769450fabc1bbfb5"),
    "vocab.json": Pinned(2776833, "ca10d7e9fb3ed18575dd1e277a2579c16d108e32f27439684afa0e10b1440910"),
    "merges.txt": Pinned(1671853, "8831e4f1a044471340f7c0a83d7bd71306a5b867e95fd870f74d0c5308a904d5"),
    "added_tokens.json": Pinned(537, "485982fbca98dd8bf990425c870c97159ff27f5aa5394ea7c75e25d461c7842d"),
    "special_tokens_map.json": Pinned(965, "7c677c00f2792dc30d2a0dc450f936cf226c30d3b86d309d9293e9e391f3c850"),
}


class WeightsError(Exception):
    """The files are missing, not the pinned ones, or cannot be prepared for loading."""


def hub_cache(env: Mapping[str, str]) -> Path:
    """The Hugging Face hub cache, as huggingface_hub finds it."""
    if env.get("HF_HUB_CACHE"):
        return Path(env["HF_HUB_CACHE"]).expanduser()
    home = Path(env["HF_HOME"]).expanduser() if env.get("HF_HOME") else Path.home() / ".cache" / "huggingface"
    return home / "hub"


def own_cache(env: Mapping[str, str]) -> Path:
    """Where the bridge keeps the staged folder and the verification results."""
    base = Path(env["XDG_CACHE_HOME"]).expanduser() if env.get("XDG_CACHE_HOME") else Path.home() / ".cache"
    return base / "openskydive" / "locate"


def folder_of(env: Mapping[str, str]) -> Path:
    if env.get(WEIGHTS_SETTING):
        return Path(env[WEIGHTS_SETTING]).expanduser()
    return hub_cache(env) / f"models--{REPO.replace('/', '--')}" / "snapshots" / REVISION


def present(folder: Path, manifest: Mapping[str, Pinned] = MANIFEST) -> str | None:
    """Why the files are not all there with their pinned sizes, or None. Cheap: no hashing."""
    missing = [name for name in manifest if not (folder / name).is_file()]
    if missing:
        return (f"the model's files are not on this machine (missing {', '.join(missing)} in {folder}); "
                f"download them (about 4.5 GB) as docs/local-model.md says: {DOCS}")
    wrong = [name for name, pinned in manifest.items() if (folder / name).stat().st_size != pinned.size]
    if wrong:
        return f"{', '.join(wrong)} in {folder} are not the pinned revision {REVISION[:8]} of {REPO}"
    return None


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as file:
        while chunk := file.read(8 << 20):
            digest.update(chunk)
    return digest.hexdigest()


def verify(folder: Path, record: Path, manifest: Mapping[str, Pinned] = MANIFEST) -> dict[str, Path]:
    """Each manifest file's resolved path, once its content is the pinned one; else ``WeightsError``."""
    why = present(folder, manifest)
    if why is not None:
        raise WeightsError(why)
    try:
        known = json.loads(record.read_text(encoding="utf-8"))
    except (OSError, ValueError):
        known = {}
    resolved, changed = {}, False
    for name, pinned in manifest.items():
        path = (folder / name).resolve()
        facts = path.stat()
        key, seen = str(path), known.get(str(path))
        if not (isinstance(seen, dict) and seen.get("size") == facts.st_size
                and seen.get("mtime_ns") == facts.st_mtime_ns and seen.get("sha256") == pinned.sha256):
            if facts.st_size != pinned.size or sha256(path) != pinned.sha256:
                raise WeightsError(f"{name} in {folder} is not the pinned revision {REVISION[:8]} of {REPO}: "
                                   "its content differs")
            known[key] = {"size": facts.st_size, "mtime_ns": facts.st_mtime_ns, "sha256": pinned.sha256}
            changed = True
        resolved[name] = path
    if changed:
        record.parent.mkdir(parents=True, exist_ok=True)
        partial = record.with_suffix(".tmp")
        partial.write_text(json.dumps(known, indent=1), encoding="utf-8")
        os.replace(partial, record)
    return resolved


def _copy_verified(source: Path, target: Path, expected: str) -> None:
    # A standard Windows account cannot always create symlinks, and a hard link cannot span volumes.
    # Publish only a complete verified copy. Keep temporary files outside the directory the model loads.
    with tempfile.TemporaryDirectory(dir=target.parent.parent) as temp:
        partial = Path(temp) / target.name
        shutil.copyfile(source, partial)
        if sha256(partial) != expected:
            raise WeightsError(f"{target.name} changed while preparing the local model")
        os.replace(partial, target)


def stage(files: Mapping[str, Path], into: Path, manifest: Mapping[str, Pinned] = MANIFEST) -> Path:
    """A folder holding exactly these files (links to them), for a backend to load. Anything else there goes."""
    into.mkdir(parents=True, exist_ok=True)
    for entry in into.iterdir():
        if entry.name not in files:
            if entry.is_dir() and not entry.is_symlink():
                shutil.rmtree(entry)
            else:
                entry.unlink()
    for name, source in files.items():
        target = into / name
        if target.is_symlink() and target.resolve() == source:
            continue
        if target.exists() or target.is_symlink():
            if not target.is_symlink() and os.path.samefile(target, source):
                continue
            if (not target.is_symlink() and name in manifest and target.is_file()
                    and target.stat().st_size == manifest[name].size and sha256(target) == manifest[name].sha256):
                continue
            target.unlink()
        try:
            target.symlink_to(source)
        except OSError:  # Windows without the right to make links: a hard link, same volume only
            try:
                os.link(source, target)
            except OSError as error:
                if getattr(error, "winerror", None) == 17 and name in manifest:  # ERROR_NOT_SAME_DEVICE
                    try:
                        _copy_verified(source, target, manifest[name].sha256)
                        continue
                    except OSError as copy_error:
                        raise WeightsError(f"cannot copy model to {into}: {copy_error}") from copy_error
                raise WeightsError(f"cannot prepare the model's files in {into}: {error}") from error
    return into
