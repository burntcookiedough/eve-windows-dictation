"""Record and remove the speech models Eve downloaded into the shared cache.

Every model lives in the shared Hugging Face hub cache, which other tools may
also use. Eve writes no marker inside that cache. Instead, before a download, Eve
creates the repository folder itself when it doesn't exist yet, and records
the repository and the folder's creation time in its own profile. Removal deletes
only folders that still match such a record, so a model that was already
cached, or a folder another tool recreated later, is always kept.
"""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, field
import json
import logging
import os
from pathlib import Path
import shutil
import stat

from transcription.catalog import FASTER_WHISPER_CATALOG
from transcription.model_download import _repo_cache_dir

logger = logging.getLogger(__name__)

RECORD_FILE_NAME = "downloaded-models.json"
_CATALOG_MODELS = {item.repo_id: str(item.model) for item in FASTER_WHISPER_CATALOG}


@dataclass
class RemovalResult:
    removed: list[str] = field(default_factory=list)
    kept_in_use: list[str] = field(default_factory=list)
    failed: list[str] = field(default_factory=list)
    freed_bytes: int = 0


def _record_path() -> Path | None:
    # Only a server launched by Eve has a profile to hold the record.
    settings_file = os.environ.get("MURMUR_SETTINGS_FILE")
    return Path(settings_file).expanduser().parent / RECORD_FILE_NAME if settings_file else None


def _read_record(path: Path) -> dict[str, int]:
    try:
        repos = json.loads(path.read_text(encoding="utf-8")).get("repos", {})
    except (OSError, ValueError, AttributeError):
        return {}
    if not isinstance(repos, dict):
        return {}
    return {
        repo_id: created
        for repo_id, created in repos.items()
        if repo_id in _CATALOG_MODELS and type(created) is int
    }


def _write_record(path: Path, repos: dict[str, int]) -> None:
    temporary = path.with_name(path.name + ".tmp")
    temporary.write_text(json.dumps({"version": 1, "repos": repos}), encoding="utf-8")
    os.replace(temporary, path)


def _folder_identity(repo_dir: Path) -> int | None:
    """Return the creation time of a plain directory, or None for anything else."""
    try:
        info = os.lstat(repo_dir)
    except OSError:
        return None
    if not stat.S_ISDIR(info.st_mode):
        return None
    if getattr(info, "st_file_attributes", 0) & getattr(stat, "FILE_ATTRIBUTE_REPARSE_POINT", 0):
        return None
    # On Windows (Python 3.11), st_ctime_ns is the creation time.
    return info.st_ctime_ns


def claim_new_download(repo_id: str) -> None:
    """Create ``repo_id``'s cache folder and record it, if the folder doesn't exist yet.

    ``mkdir`` fails if any other tool created the folder first, so a record
    proves that Eve created it. Call this before downloading into the folder.
    """
    record = _record_path()
    repo_dir = _repo_cache_dir(repo_id)
    if record is None or repo_dir is None or repo_id not in _CATALOG_MODELS:
        return
    try:
        repo_dir.parent.mkdir(parents=True, exist_ok=True)
        repo_dir.mkdir()
    except OSError:
        return  # Already cached or created by another tool: never Eve's.
    identity = _folder_identity(repo_dir)
    if identity is None:
        return
    try:
        repos = _read_record(record)
        repos[repo_id] = identity
        _write_record(record, repos)
    except OSError:
        logger.warning("Could not record a downloaded speech model.")


def _uses_folder(model: str, repo_dir: Path) -> bool:
    """Whether ``model`` is a local path inside ``repo_dir``."""
    try:
        return Path(model).resolve().is_relative_to(repo_dir.resolve())
    except (OSError, ValueError):
        return False


def _folder_size(repo_dir: Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(repo_dir):
        for name in files:
            try:
                total += os.lstat(os.path.join(root, name)).st_size
            except OSError:
                pass
    return total


def remove_owned_models(models_in_use: Iterable[str]) -> RemovalResult:
    """Delete recorded, unchanged, unused model folders. Keep everything else."""
    record = _record_path()
    if record is None:
        return RemovalResult()
    in_use = set(models_in_use)
    recorded = _read_record(record)
    repos = dict(recorded)
    result = RemovalResult()
    for repo_id, created in sorted(repos.items()):
        model = _CATALOG_MODELS[repo_id]
        repo_dir = _repo_cache_dir(repo_id)
        assert repo_dir is not None
        if not os.path.lexists(repo_dir):
            del repos[repo_id]
            continue
        if _folder_identity(repo_dir) != created:
            # Another tool recreated this folder: it is no longer Eve's.
            del repos[repo_id]
            continue
        if model in in_use or repo_id in in_use or any(_uses_folder(item, repo_dir) for item in in_use):
            result.kept_in_use.append(model)
            continue
        size = _folder_size(repo_dir)
        shutil.rmtree(repo_dir, ignore_errors=True)
        if os.path.lexists(repo_dir):
            result.failed.append(model)
        else:
            del repos[repo_id]
            result.removed.append(model)
            result.freed_bytes += size
    if repos != recorded:
        try:
            _write_record(record, repos)
        except OSError:
            logger.warning("Could not update the downloaded speech model record.")
    return result
